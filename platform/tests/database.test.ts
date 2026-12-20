import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
test("PostgreSQL RLS blocks reads and writes across tenant contexts", async () => {
  const db = new PGlite();
  try {
    await db.exec(await readFile(new URL("../migrations/001_control.sql", import.meta.url), "utf8"));
    await db.exec(
      "CREATE ROLE platform_test; GRANT SELECT,INSERT,UPDATE,DELETE ON platform_records TO platform_test; SET ROLE platform_test;",
    );
    const a = "00000000-0000-4000-8000-000000000001",
      b = "00000000-0000-4000-8000-000000000002";
    await db.query("SELECT set_config('app.tenant_id',$1,false)", [a]);
    await db.query("INSERT INTO platform_records VALUES ($1,$2,$3,$4)", [
      a,
      "sample",
      "one",
      { value: "tenant-a" },
    ]);
    await db.query("SELECT set_config('app.tenant_id',$1,false)", [b]);
    assert.equal((await db.query("SELECT * FROM platform_records")).rows.length, 0);
    await assert.rejects(
      db.query("INSERT INTO platform_records VALUES ($1,$2,$3,$4)", [a, "sample", "two", { value: "wrong" }]),
      /row-level security/,
    );
    await db.query("INSERT INTO platform_records VALUES ($1,$2,$3,$4)", [
      b,
      "sample",
      "one",
      { value: "tenant-b" },
    ]);
    assert.equal((await db.query("SELECT * FROM platform_records WHERE tenant_id=$1", [a])).rows.length, 0);
    await db.query("SELECT set_config('app.tenant_id','',false)");
    assert.equal((await db.query("SELECT * FROM platform_records")).rows.length, 0);
  } finally {
    await db.close();
  }
});
