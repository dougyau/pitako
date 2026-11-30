import { createRequire } from "node:module";
import type { Pointer } from "bun:ffi";

const require = createRequire(import.meta.url);
const SQLITE_OPEN_READWRITE = 2;
const SQLITE_READONLY = 8;
const SQLITE_CANTOPEN = 14;
const SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE = 1006;
const cString = (value: string) => Buffer.from(`${value}\0`);
// Bun exposes the address on dlopen symbols, including data such as ffi_type_pointer.
function symbolAddress(symbol: unknown): Pointer {
  const address = (symbol as { readonly ptr?: Pointer }).ptr;
  if (!address) throw new Error("Bun did not expose a native symbol address.");
  return address;
}

export class SqliteReadSafetyError extends Error {
  constructor(cause: unknown) {
    super("Cannot safely open the SQLite WAL for reading on Darwin without checkpointing.", { cause });
  }
}

function loadNative() {
  // Apple's libffi FFI_DEFAULT_ABI: FFI_UNIX64 on x64 and FFI_SYSV on arm64.
  const abi = process.arch === "x64" ? 2 : process.arch === "arm64" ? 1 : undefined;
  if (abi === undefined) throw new Error("Unsupported Darwin SQLite architecture.");
  const { dlopen, ptr } = require("bun:" + "ffi") as typeof import("bun:ffi");
  const sqlite = dlopen("/usr/lib/libsqlite3.dylib", {
    sqlite3_open_v2: { args: ["ptr", "ptr", "i32", "ptr"], returns: "i32" },
    sqlite3_close: { args: ["ptr"], returns: "i32" },
    sqlite3_exec: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    sqlite3_errmsg: { args: ["ptr"], returns: "cstring" },
    sqlite3_errstr: { args: ["i32"], returns: "cstring" },
    sqlite3_sourceid: { args: [], returns: "cstring" },
    sqlite3_db_config: { args: [], returns: "void" },
  }).symbols;
  const ffi = dlopen("/usr/lib/libffi.dylib", {
    ffi_prep_cif_var: { args: ["ptr", "u32", "u32", "u32", "ptr", "ptr"], returns: "i32" },
    ffi_call: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "void" },
    ffi_type_pointer: { args: [], returns: "void" },
    ffi_type_sint32: { args: [], returns: "void" },
  }).symbols;
  const pointer = symbolAddress(ffi.ffi_type_pointer);
  const integer = symbolAddress(ffi.ffi_type_sint32);
  const configureAddress = symbolAddress(sqlite.sqlite3_db_config);

  return {
    sqlite,
    disableCloseCheckpoint(db: bigint) {
      // db_config is variadic. Use libffi for both Darwin ABIs, keeping its
      // 32/40-byte ffi_cif, pointer arrays and argument storage in one buffer.
      const storage = new BigUint64Array(19);
      const cif = storage.subarray(0, 5);
      const types = storage.subarray(5, 9);
      const values = storage.subarray(9, 13);
      const args = storage.subarray(13, 17);
      const enabled = storage.subarray(17, 18);
      const result = storage.subarray(18);
      types.set([pointer, integer, integer, pointer].map(BigInt));
      values.set([db, SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, 1, ptr(enabled)].map(BigInt));
      args.set([0, 8, 16, 24].map(offset => BigInt(ptr(values, offset))));
      if (ffi.ffi_prep_cif_var(cif, abi, 2, 4, integer, types) !== 0)
        throw new Error("Could not prepare sqlite3_db_config.");
      ffi.ffi_call(cif, configureAddress, result, args);
      if (result[0] !== 0n || enabled[0] !== 1n)
        throw new Error("SQLite did not disable close-time checkpoints.");
    },
  };
}

let native: ReturnType<typeof loadNative> | undefined;

/** Keep a configured bootstrap reader open until Bun has opened the same WAL. */
export function withDarwinWalReader(file: string, sourceId: () => unknown, busyTimeout: number, read: () => void): void {
  let lib: ReturnType<typeof loadNative>;
  try {
    lib = native ??= loadNative();
    if (sourceId() !== String(lib.sqlite.sqlite3_sourceid()))
      throw new Error("Bun does not use the system SQLite library.");
  } catch (error) {
    throw new SqliteReadSafetyError(error);
  }

  const { sqlite } = lib;
  const out = new BigUint64Array(1);
  try {
    try {
      const opened = sqlite.sqlite3_open_v2(cString(file), out, SQLITE_OPEN_READWRITE, null);
      if (opened !== 0 || !out[0]) throw new Error(String(sqlite.sqlite3_errstr(opened)));
      // Until the first page access the pager has no WAL to checkpoint, even if configuration fails.
      lib.disableCloseCheckpoint(out[0]);
    } catch (error) { throw new SqliteReadSafetyError(error); }

    // query_only protects SQL writes; NO_CKPT_ON_CLOSE protects the main file
    // even if a writer left committed frames in the WAL before our first read.
    const db = out[0]!;
    const sql = cString(`PRAGMA busy_timeout=${busyTimeout}; PRAGMA query_only=ON; BEGIN; PRAGMA schema_version;`);
    const result = sqlite.sqlite3_exec(db, sql, null, null, null);
    if (result !== 0) {
      const cause = new Error(String(sqlite.sqlite3_errmsg(db)));
      const code = result & 0xff;
      if (code === SQLITE_CANTOPEN || code === SQLITE_READONLY) throw new SqliteReadSafetyError(cause);
      throw cause;
    }
    read();
  } finally {
    const db = out[0]!;
    if (db) {
      const closed = sqlite.sqlite3_close(db);
      if (closed !== 0) throw new SqliteReadSafetyError(new Error(String(sqlite.sqlite3_errstr(closed))));
    }
  }
}
