// Unit test bundles have no Worker sockets. A test that sends mail over SMTP passes its own connect to useConnect.
export const connect = () => { throw Error("no sockets in tests") }
