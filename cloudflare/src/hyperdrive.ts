// The mysql2 types need Node type definitions, which conflict with the Workers types.
interface MySQL {
  query(sql: string, values: string[]): Promise<[unknown, unknown]>
  end(): Promise<void>
}

// Drivers load on first use, so deployments on other backends never evaluate them.
export async function querySQL(binding: Hyperdrive, dialect: string, sql: string, params: string[]) {
  if (dialect === "mysql") {
    const { createConnection } = await import("mysql2/promise")
    const { host, port, user, password, database } = binding
    // Workers forbid eval, which mysql2 uses by default to compile row parsers.
    const client = await createConnection({ host, port, user, password, database, disableEval: true }) as unknown as MySQL
    try {
      const [rows] = await client.query(sql, params)
      return rows as { data: string }[]
    } finally {
      await client.end()
    }
  }
  const { default: postgres } = await import("postgres")
  const client = postgres(binding.connectionString, { prepare: false, max: 1 })
  try {
    let index = 0
    return await client.unsafe(sql.replace(/\?/g, () => "$" + ++index), params) as unknown as { data: string }[]
  } finally {
    await client.end()
  }
}
