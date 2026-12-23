// Unit test bundles have no Node sockets. database.test.mjs covers the real drivers.
export const alias = { "mysql2/promise": "./test/fixtures/sql.mjs", postgres: "./test/fixtures/sql.mjs" }
