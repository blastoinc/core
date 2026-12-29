// Unit test bundles have no Node sockets. database.test.mjs covers the real drivers.
export const alias = { "#blasto-program": "./test/fixtures/blasto.mjs", "#blasto-services": "./test/fixtures/services.mjs",
  "cloudflare:sockets": "./test/fixtures/sockets.mjs", "mysql2/promise": "./test/fixtures/sql.mjs", postgres: "./test/fixtures/sql.mjs" }
