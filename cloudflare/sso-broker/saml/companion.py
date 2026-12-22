"""Private WSGI handler for the SAML service binding. Requires SignXML 4 and lxml."""
import base64
import json
from datetime import datetime, timezone

from lxml import etree
from signxml import SignatureConfiguration, XMLVerifier

MD = "{urn:oasis:names:tc:SAML:2.0:metadata}"
P = "{urn:oasis:names:tc:SAML:2.0:protocol}"
A = "{urn:oasis:names:tc:SAML:2.0:assertion}"
DS = "{http://www.w3.org/2000/09/xmldsig#}"
POST = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"


def require(condition):
    if not condition:
        raise ValueError()


def parse(raw):
    root = etree.fromstring(raw, etree.XMLParser(resolve_entities=False, load_dtd=False, no_network=True))
    require(not root.getroottree().docinfo.doctype)
    return root


def instant(value):
    result = datetime.fromisoformat(value)
    require(result.tzinfo is not None)
    return result.timestamp()


def metadata(xml):
    root = parse(xml.encode())
    require(root.tag == MD + "EntityDescriptor")
    if root.get("validUntil"):
        require(instant(root.get("validUntil")) > datetime.now(timezone.utc).timestamp())
    idp, = root.findall(MD + "IDPSSODescriptor")
    certs = [cert.text for key in idp.findall(MD + "KeyDescriptor") if key.get("use", "signing") == "signing"
             for cert in key.findall(".//" + DS + "X509Certificate")]

    def endpoint(kind):
        return next((item.get("Location") for item in idp.findall(MD + kind) if item.get("Binding") == POST), None)

    sso = endpoint("SingleSignOnService")
    require(certs and sso)
    return dict(entity_id=root.attrib["entityID"], certs=certs, sso_url=sso, slo_url=endpoint("SingleLogoutService"))


def signed(assertion, certs):
    signature, = assertion.findall(DS + "Signature")
    reference, = signature.findall(DS + "SignedInfo/" + DS + "Reference")
    require(reference.get("URI") == "#" + assertion.attrib["ID"])
    for cert in certs:
        try:
            result = XMLVerifier().verify(assertion, x509_cert=cert, id_attribute="ID",
                                          expect_config=SignatureConfiguration(location="./", expect_references=1))
        except Exception:
            continue
        node = result.signed_xml
        require(node.tag == A + "Assertion" and node.attrib["ID"] == assertion.attrib["ID"])
        return node
    raise ValueError()


def verify(data):
    tree = parse(base64.b64decode(data["response"], validate=True))
    require(tree.tag == P + "Response" and tree.get("Destination") == data["acs"]
            and tree.get("InResponseTo") == data["request_id"])
    require(tree.find(P + "Status/" + P + "StatusCode").get("Value") == "urn:oasis:names:tc:SAML:2.0:status:Success")
    assertion, = tree.iter(A + "Assertion")
    require(assertion.getparent() is tree)
    # Only read identity, policy and request bindings from SignXML's verified subtree.
    user = signed(assertion, data["certs"])
    require(user.findtext(A + "Issuer") == data["entity_id"])
    conditions, = user.findall(A + "Conditions")
    now = datetime.now(timezone.utc).timestamp()
    require(instant(conditions.attrib["NotBefore"]) <= now + 60 and now - 60 < instant(conditions.attrib["NotOnOrAfter"]))
    audiences = conditions.findall(A + "AudienceRestriction")
    require(audiences and all(data["audience"] in [v.text for v in group.findall(A + "Audience")] for group in audiences))
    subject, = user.findall(A + "Subject")
    confirmation, = subject.findall(A + "SubjectConfirmation")
    require(confirmation.get("Method") == "urn:oasis:names:tc:SAML:2.0:cm:bearer")
    proof, = confirmation.findall(A + "SubjectConfirmationData")
    require(proof.get("Recipient") == data["acs"] and proof.get("InResponseTo") == data["request_id"]
            and now - 60 < instant(proof.attrib["NotOnOrAfter"]))
    auth, = user.findall(A + "AuthnStatement")
    context = auth.findtext(A + "AuthnContext/" + A + "AuthnContextClassRef")
    amr = ["mfa"] if context in ("https://refeds.org/profile/mfa", "http://schemas.microsoft.com/claims/multipleauthn") else []
    attrs = {a.get("Name"): [v.text for v in a.findall(A + "AttributeValue")]
             for a in user.findall(A + "AttributeStatement/" + A + "Attribute")}
    email = (attrs.get("email") or attrs.get("http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress") or [""])[0]
    return dict(sub=subject.findtext(A + "NameID"), email=email, email_verified=bool(email), amr=amr,
                groups=attrs.get(data.get("group_claim", "groups"), []), index=auth.get("SessionIndex"))


def application(environ, start_response):
    try:
        size = int(environ["CONTENT_LENGTH"])
        require(environ["REQUEST_METHOD"] == "POST" and 0 < size <= 2000000)
        data = json.loads(environ["wsgi.input"].read(size))
        output = metadata(data["metadata"]) if "metadata" in data else verify(data)
        status = "200 OK"
    except Exception:
        status, output = "400 Bad Request", {}
    start_response(status, [("Content-Type", "application/json"), ("Cache-Control", "no-store")])
    return [json.dumps(output).encode()]
