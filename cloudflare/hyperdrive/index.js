import postgres from "postgres"
import mysql from "mysql2/promise"
import { ForemanState as Base } from "../src/foreman_do"
export { default, ContainerWorker } from "../src/index"

async function querySQL(binding, dialect, sql, params) {
  if (dialect === "mysql") {
    const client = await mysql.createConnection(binding.connectionString)
    try {
      return (await client.query(sql, params))[0]
    } finally {
      await client.end()
    }
  }
  const client = postgres(binding.connectionString, { prepare: false, max: 1 })
  try {
    let index = 0
    return await client.unsafe(sql.replace(/\?/g, () => "$" + ++index), params)
  } finally {
    await client.end()
  }
}

export class ForemanState extends Base {
  constructor(ctx, env) {
    super(ctx, { ...env, querySQL })
  }
}
