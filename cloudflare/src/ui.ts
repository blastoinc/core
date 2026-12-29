import logos from "../../blasto_node/provider_logos.json"
import dashboard from "../../blasto_node/dashboard.js"
import login from "../../blasto_node/login.js"

export const html = dashboard.replace("/*__LOGOS__*/{}", JSON.stringify(logos))
export const loginPage = login
