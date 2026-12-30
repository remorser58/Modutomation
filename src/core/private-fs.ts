import { dlopen, read } from "bun:ffi";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, toNamespacedPath } from "node:path";
import { ModuConfigError } from "./errors.ts";

const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const INVALID_FILE_ATTRIBUTES = 0xffffffff;
const FILE_ALL_ACCESS = 0x1f01ff;
const OBJECT_AND_CONTAINER_INHERIT = 3;
const SE_FILE_OBJECT = 1;
const OWNER_AND_DACL_SECURITY_INFORMATION = 5;
const ERROR_ALREADY_EXISTS = 183;

function windowsSecurity() {
  const kernel = dlopen("kernel32.dll", {
    CreateDirectoryW: { args: ["ptr", "ptr"], returns: "i32" },
    GetFileAttributesW: { args: ["ptr"], returns: "u32" },
    GetLastError: { args: [], returns: "u32" },
    LocalFree: { args: ["ptr"], returns: "ptr" },
    MoveFileExW: { args: ["ptr", "ptr", "u32"], returns: "i32" },
  }).symbols;
  const security = dlopen("advapi32.dll", {
    GetTokenInformation: { args: ["i64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    ConvertSidToStringSidW: { args: ["ptr", "ptr"], returns: "i32" },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: {
      args: ["ptr", "u32", "ptr", "ptr"],
      returns: "i32",
    },
    GetNamedSecurityInfoW: {
      args: ["ptr", "u32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"],
      returns: "u32",
    },
    GetAce: { args: ["ptr", "u32", "ptr"], returns: "i32" },
    EqualSid: { args: ["ptr", "ptr"], returns: "i32" },
    IsWellKnownSid: { args: ["ptr", "u32"], returns: "i32" },
  }).symbols;
  const wide = (text: string) => Buffer.from(text + "\0", "utf16le");
  const name = (path: string) => wide(toNamespacedPath(resolve(path)));
  const failure = (path: string, reason: string): never => {
    throw new ModuConfigError(
      `Windows cannot protect ${path} (${reason}). Use a new private NTFS directory: --config-dir "%APPDATA%\\modutomation-private". Remove links and restrict existing data to your account before copying it.`,
      { configPath: path },
    );
  };
  // GetCurrentProcessToken() is a Windows SDK pseudo-handle. TOKEN_USER starts with a SID pointer.
  const processToken = -4n;
  const tokenUser = 1;
  const length = Buffer.alloc(4);
  security.GetTokenInformation(processToken, tokenUser, null, 0, length);
  const token = Buffer.alloc(length.readUInt32LE());
  if (!security.GetTokenInformation(processToken, tokenUser, token, token.length, length)) {
    throw new ModuConfigError("Cannot identify the current Windows account");
  }
  const user = () => token.readBigUInt64LE();
  const text = Buffer.alloc(8);
  if (!security.ConvertSidToStringSidW(user(), text))
    throw new ModuConfigError("Cannot read Windows SID");
  let sid = "";
  const address = text.readBigUInt64LE();
  try {
    for (let offset = 0; ; offset += 2) {
      const unit = read.u16(address, offset);
      if (!unit) break;
      sid += String.fromCharCode(unit);
    }
  } finally {
    kernel.LocalFree(address);
  }

  function attributes(path: string): number {
    const flags = kernel.GetFileAttributesW(name(path));
    if (flags === INVALID_FILE_ATTRIBUTES) {
      const error = kernel.GetLastError();
      if (error !== 2 && error !== 3) failure(path, "GetFileAttributesW " + error);
    } else if (flags & FILE_ATTRIBUTE_REPARSE_POINT) {
      failure(path, "reparse point");
    }
    return flags;
  }
  function rejectLinks(path: string): void {
    let current = resolve(path);
    for (;;) {
      attributes(current);
      const parent = dirname(current);
      if (current === parent) return;
      current = parent;
    }
  }

  function checkAcl(path: string, isDirectory: boolean): void {
    const owner = Buffer.alloc(8);
    const acl = Buffer.alloc(8);
    const descriptor = Buffer.alloc(8);
    const error = security.GetNamedSecurityInfoW(
      name(path),
      SE_FILE_OBJECT,
      OWNER_AND_DACL_SECURITY_INFORMATION,
      owner,
      null,
      acl,
      null,
      descriptor,
    );
    if (error) failure(path, "GetNamedSecurityInfoW " + error);
    try {
      const dacl = acl.readBigUInt64LE();
      const ownerSid = owner.readBigUInt64LE();
      const trusted = (principal: bigint) =>
        security.EqualSid(principal, user()) ||
        security.IsWellKnownSid(principal, 22) ||
        security.IsWellKnownSid(principal, 26); // SYSTEM and local administrators
      if (!dacl || !ownerSid || !trusted(ownerSid)) failure(path, "invalid owner or missing DACL");
      const ace = Buffer.alloc(8);
      let fullAccess = false;
      // ACL.AceCount is at byte 4. ACCESS_ALLOWED_ACE contains its SID after the header and mask.
      for (let i = 0; i < read.u16(dacl, 4); i += 1) {
        if (!security.GetAce(dacl, i, ace)) failure(path, "invalid DACL");
        const entry = ace.readBigUInt64LE();
        const type = read.u8(entry);
        if (type === 1) continue; // ACCESS_DENIED_ACE
        const principal = entry + 8n;
        if (type !== 0 || !trusted(principal)) failure(path, "untrusted access rule");
        const flags = read.u8(entry, 1);
        const inheritable = (flags & 15) === OBJECT_AND_CONTAINER_INHERIT;
        if (
          security.EqualSid(principal, user()) &&
          (read.u32(entry, 4) & FILE_ALL_ACCESS) === FILE_ALL_ACCESS &&
          (!isDirectory || inheritable)
        )
          fullAccess = true;
      }
      if (!fullAccess) failure(path, "missing owner access or inheritance");
    } finally {
      kernel.LocalFree(descriptor.readBigUInt64LE());
    }
  }

  function makeDirectory(path: string): void {
    const descriptor = Buffer.alloc(8);
    const sddl = wide("O:" + sid + "D:P(A;OICI;FA;;;" + sid + ")");
    if (!security.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, descriptor, null))
      failure(path, "invalid security descriptor");
    try {
      // SECURITY_ATTRIBUTES on Win64 has a pointer aligned to eight bytes.
      const attrs = Buffer.alloc(24);
      attrs.writeUInt32LE(attrs.length);
      attrs.writeBigUInt64LE(descriptor.readBigUInt64LE(), 8);
      if (!kernel.CreateDirectoryW(name(path), attrs)) {
        const error = kernel.GetLastError();
        if (error !== ERROR_ALREADY_EXISTS) failure(path, "CreateDirectoryW " + error);
      }
    } finally {
      kernel.LocalFree(descriptor.readBigUInt64LE());
    }
    attributes(path);
    checkAcl(path, true);
  }
  function directory(path: string): void {
    const dir = resolve(path);
    rejectLinks(dir);
    const missing: string[] = [];
    for (
      let current = dir;
      attributes(current) === INVALID_FILE_ATTRIBUTES;
      current = dirname(current)
    ) {
      if (current === dirname(current)) failure(path, "missing volume");
      missing.unshift(current);
    }
    for (const folder of missing) makeDirectory(folder);
    if (!missing.length) checkAcl(dir, true);
  }
  function file(path: string): void {
    rejectLinks(path);
    if (attributes(path) === INVALID_FILE_ATTRIBUTES) return;
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) failure(path, "expected an unlinked regular file");
    checkAcl(path, false);
  }
  function replace(from: string, to: string): void {
    const MOVEFILE_REPLACE_EXISTING = 1;
    const MOVEFILE_WRITE_THROUGH = 8;
    if (
      !kernel.MoveFileExW(name(from), name(to), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)
    )
      failure(to, "MoveFileExW " + kernel.GetLastError());
  }
  return { directory, file, rejectLinks, replace };
}

const windows = process.platform === "win32" ? windowsSecurity() : undefined;

export function rejectWindowsLinks(path: string): void {
  windows?.rejectLinks(path);
}

export function ensurePrivateDir(dir: string): void {
  if (windows) windows.directory(dir);
  else mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function checkPrivateFile(path: string): void {
  windows?.file(path);
}

export function atomicWriteText(filePath: string, content: string, mode = 0o600): void {
  const dir = dirname(filePath);
  ensurePrivateDir(dir);
  checkPrivateFile(filePath);
  const tmpPath = join(dir, `.modu-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  let created = false;
  try {
    const fd = openSync(tmpPath, "wx", mode);
    created = true;
    try {
      checkPrivateFile(tmpPath);
      writeFileSync(fd, content, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (windows) windows.replace(tmpPath, filePath);
    else renameSync(tmpPath, filePath);
  } catch (cause) {
    if (created) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // no-excuse-ok: catch (preserve the original write or replacement error)
      }
    }
    throw new ModuConfigError(
      `Failed to write file atomically (${filePath}): ${cause instanceof Error ? cause.message : String(cause)}`,
      { configPath: filePath, cause },
    );
  }
}
