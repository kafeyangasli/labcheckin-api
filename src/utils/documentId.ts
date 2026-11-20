import { Buffer } from "node:buffer";

export function isFirestoreDocumentId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= 1500 &&
    !value.includes("/") &&
    value !== "." &&
    value !== ".." &&
    !/^__.*__$/su.test(value) &&
    !/\p{Surrogate}/u.test(value)
  );
}
