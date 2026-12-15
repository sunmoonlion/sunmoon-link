// One request on stdin from Link. Keep target, contents and revision out of argv.
import fs from "node:fs";
import path from "node:path";
import { checkedWrite, WriteConflict } from "./fileWrite.js";

function write() {
  const { target, dataBase64, before } = JSON.parse(fs.readFileSync(0, "utf8"));
  const parent = path.dirname(target);
  const dir = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const pinned = "/proc/self/fd/" + dir;
    if (fs.realpathSync.native(pinned) !== parent || fs.realpathSync.native(parent) !== parent)
      throw new Error("directory changed");
    const snapshot = checkedWrite(target, Buffer.from(dataBase64, "base64"), before, path.join(pinned, path.basename(target)));
    return { result: { snapshot } };
  } finally { fs.closeSync(dir); }
}

try { process.stdout.write(JSON.stringify(write())); }
catch (e) {
  process.stdout.write(JSON.stringify({ error: e instanceof WriteConflict
    ? { code: -32015, message: "file_changed" } : { code: -32016, message: "file_write_pending" } }));
}
