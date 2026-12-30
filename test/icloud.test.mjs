import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { icloudStatus, readAccountAuth, repairICloud } from "../dist/icloud.js";

function accountsFixture(messagesOn, icloudOn) {
  const dir = mkdtempSync(join(tmpdir(), "imsg-icloud-"));
  const path = join(dir, "Accounts4.sqlite");
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE ZACCOUNTTYPE (Z_PK INTEGER PRIMARY KEY, ZIDENTIFIER VARCHAR);
    CREATE TABLE ZACCOUNT (Z_PK INTEGER PRIMARY KEY, ZACCOUNTTYPE INTEGER, ZAUTHENTICATED INTEGER, ZUSERNAME VARCHAR);
    INSERT INTO ZACCOUNTTYPE VALUES (1, 'com.apple.account.IdentityServices'), (2, 'com.apple.account.AppleAccount'), (3, 'com.apple.account.AppleIDAuthentication');
    INSERT INTO ZACCOUNT VALUES (1, 1, ${messagesOn ? 1 : 0}, 'owner@example.com');
    INSERT INTO ZACCOUNT VALUES (2, 2, ${icloudOn ? 1 : 0}, 'owner@example.com');
    INSERT INTO ZACCOUNT VALUES (3, 3, 1, 'owner@example.com');
  `);
  db.close();
  return { dir, path };
}

test("reads Messages and iCloud sign-in separately from the Apple ID row", () => {
  const { dir, path } = accountsFixture(false, false);
  try {
    assert.deepEqual(readAccountAuth(path), {
      messages: false,
      icloud: false,
      appleId: "owner@example.com",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("status says the password is missing, and repair does not invent one", async () => {
  const { dir, path } = accountsFixture(false, true);
  const prevDb = process.env.IMESSAGE_ACCOUNTS_DB;
  const prevVault = process.env.IMESSAGE_ICLOUD_VAULT;
  process.env.IMESSAGE_ACCOUNTS_DB = path;
  process.env.IMESSAGE_ICLOUD_VAULT = "0";
  try {
    const config = { stateDir: dir };
    const status = await icloudStatus(config);
    assert.equal(status.signed_in, false);
    assert.equal(status.vault_saved, false);
    assert.match(status.next, /icloud-save/);
    assert.equal(JSON.stringify(status).includes("password"), true);
    const repaired = await repairICloud(config, { force: true });
    assert.equal(repaired.vault_saved, false);
    assert.equal(repaired.signed_in, false);
  } finally {
    if (prevDb === undefined) delete process.env.IMESSAGE_ACCOUNTS_DB;
    else process.env.IMESSAGE_ACCOUNTS_DB = prevDb;
    if (prevVault === undefined) delete process.env.IMESSAGE_ICLOUD_VAULT;
    else process.env.IMESSAGE_ICLOUD_VAULT = prevVault;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved password can report that Apple still wants a verification code", async () => {
  const { dir, path } = accountsFixture(false, false);
  const prev = {
    db: process.env.IMESSAGE_ACCOUNTS_DB,
    vault: process.env.IMESSAGE_ICLOUD_VAULT,
    repair: process.env.IMESSAGE_ICLOUD_REPAIR_RESULT,
  };
  process.env.IMESSAGE_ACCOUNTS_DB = path;
  process.env.IMESSAGE_ICLOUD_VAULT = "1";
  process.env.IMESSAGE_ICLOUD_REPAIR_RESULT = "needs_verification";
  try {
    const status = await repairICloud({ stateDir: dir }, { force: true });
    assert.equal(status.last_repair, "needs_verification");
    assert.match(status.next, /verification code/);
    assert.equal(status.apple_id, "owner@example.com");
  } finally {
    if (prev.db === undefined) delete process.env.IMESSAGE_ACCOUNTS_DB;
    else process.env.IMESSAGE_ACCOUNTS_DB = prev.db;
    if (prev.vault === undefined) delete process.env.IMESSAGE_ICLOUD_VAULT;
    else process.env.IMESSAGE_ICLOUD_VAULT = prev.vault;
    if (prev.repair === undefined) delete process.env.IMESSAGE_ICLOUD_REPAIR_RESULT;
    else process.env.IMESSAGE_ICLOUD_REPAIR_RESULT = prev.repair;
    rmSync(dir, { recursive: true, force: true });
  }
});
