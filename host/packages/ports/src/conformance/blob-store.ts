import { describe, expect, it } from "vitest";
import { blake3Hex } from "../blake3.js";
import {
  getVerified,
  putContentAddressed,
  type BlobListEntry,
  type BlobStore,
} from "../blob-store.js";
import { fromUtf8, sha256Hex, utf8 } from "../bytes.js";
import { isPortError } from "../errors.js";
import { uniqueName } from "../testing/index.js";

/**
 * The BlobStore contract. `make` may return the same store every time: each test works
 * under its own random prefix.
 */
export function describeBlobStore(name: string, make: () => Promise<BlobStore> | BlobStore): void {
  describe(`BlobStore conformance: ${name}`, () => {
    const setup = async (): Promise<{ store: BlobStore; prefix: string }> => ({
      store: await make(),
      prefix: `conformance/${uniqueName("blob")}/`,
    });

    it("stores and returns bytes", async () => {
      const { store, prefix } = await setup();
      const bytes = Uint8Array.from({ length: 300_000 }, (_, i) => i % 251);
      expect(await store.put(`${prefix}a`, bytes)).toEqual({ written: true });
      expect(await store.get(`${prefix}a`)).toEqual(bytes);
      expect(await store.head(`${prefix}a`)).toEqual({ size: bytes.byteLength });
    });

    it("answers null for a missing key", async () => {
      const { store, prefix } = await setup();
      expect(await store.get(`${prefix}missing`)).toBeNull();
      expect(await store.get(`${prefix}missing`, { offset: 0, length: 4 })).toBeNull();
      expect(await store.head(`${prefix}missing`)).toBeNull();
    });

    it("stores an empty object", async () => {
      const { store, prefix } = await setup();
      await store.put(`${prefix}empty`, new Uint8Array(0));
      expect(await store.get(`${prefix}empty`)).toEqual(new Uint8Array(0));
      expect(await store.head(`${prefix}empty`)).toEqual({ size: 0 });
    });

    it("reads ranges, clipped at the end", async () => {
      const { store, prefix } = await setup();
      const bytes = utf8("0123456789");
      await store.put(`${prefix}r`, bytes);
      expect(
        fromUtf8((await store.get(`${prefix}r`, { offset: 2, length: 3 })) ?? new Uint8Array()),
      ).toBe("234");
      expect(
        fromUtf8((await store.get(`${prefix}r`, { offset: 7, length: 10 })) ?? new Uint8Array()),
      ).toBe("789");
      expect(await store.get(`${prefix}r`, { offset: 10, length: 5 })).toEqual(new Uint8Array(0));
      expect(await store.get(`${prefix}r`, { offset: 0, length: 0 })).toEqual(new Uint8Array(0));
    });

    it("puts only when absent with ifAbsent", async () => {
      const { store, prefix } = await setup();
      expect(await store.put(`${prefix}once`, utf8("first"), { ifAbsent: true })).toEqual({
        written: true,
      });
      expect(await store.put(`${prefix}once`, utf8("second"), { ifAbsent: true })).toEqual({
        written: false,
      });
      expect(fromUtf8((await store.get(`${prefix}once`)) ?? new Uint8Array())).toBe("first");
    });

    it("lets exactly one of many concurrent ifAbsent puts win", async () => {
      const { store, prefix } = await setup();
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          store.put(`${prefix}race`, utf8(`writer ${i}`), { ifAbsent: true }),
        ),
      );
      expect(results.filter((result) => result.written)).toHaveLength(1);
      const winner = results.findIndex((result) => result.written);
      expect(fromUtf8((await store.get(`${prefix}race`)) ?? new Uint8Array())).toBe(
        `writer ${winner}`,
      );
    });

    it("replaces without ifAbsent", async () => {
      const { store, prefix } = await setup();
      await store.put(`${prefix}x`, utf8("one"));
      await store.put(`${prefix}x`, utf8("two"));
      expect(fromUtf8((await store.get(`${prefix}x`)) ?? new Uint8Array())).toBe("two");
    });

    it("lists by prefix in ascending order with pages", async () => {
      const { store, prefix } = await setup();
      const keys = ["b/2", "a/1", "b/10", "c", "b/1"].map((key) => `${prefix}${key}`);
      for (const key of keys) {
        await store.put(key, utf8(key));
      }
      await store.put(`${prefix.slice(0, -1)}-sibling/x`, utf8("outside"));
      const all: BlobListEntry[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await store.list(
          prefix,
          cursor === undefined ? { limit: 2 } : { limit: 2, cursor },
        );
        expect(page.keys.length).toBeLessThanOrEqual(2);
        all.push(...page.keys);
        cursor = page.cursor;
        pages += 1;
      } while (cursor !== undefined && pages < 10);
      expect(all.map((entry) => entry.key)).toEqual([...keys].sort());
      expect(all.every((entry) => entry.size === utf8(entry.key).byteLength)).toBe(true);
      const sub = await store.list(`${prefix}b/`);
      expect(sub.keys.map((entry) => entry.key)).toEqual([
        `${prefix}b/1`,
        `${prefix}b/10`,
        `${prefix}b/2`,
      ]);
      expect(sub.cursor).toBeUndefined();
    });

    it("deletes, ignoring missing keys", async () => {
      const { store, prefix } = await setup();
      await store.put(`${prefix}d1`, utf8("1"));
      await store.put(`${prefix}d2`, utf8("2"));
      await store.delete([`${prefix}d1`, `${prefix}nothing`]);
      expect(await store.get(`${prefix}d1`)).toBeNull();
      expect(await store.head(`${prefix}d2`)).toEqual({ size: 1 });
      expect((await store.list(prefix)).keys.map((entry) => entry.key)).toEqual([`${prefix}d2`]);
      await store.delete([]);
    });

    it("refuses invalid keys and ranges", async () => {
      const { store, prefix } = await setup();
      for (const key of ["", "/abs", "a//b", `${prefix}../up`, `${prefix}sp ace`, "x/", "a/./b"]) {
        await expect(store.put(key, utf8("x"))).rejects.toSatisfy((e) =>
          isPortError(e, "invalid_argument"),
        );
        await expect(store.get(key)).rejects.toSatisfy((e) => isPortError(e, "invalid_argument"));
      }
      await expect(store.get(`${prefix}k`, { offset: -1, length: 1 })).rejects.toSatisfy((e) =>
        isPortError(e, "invalid_argument"),
      );
      for (const prefixOutside of ["..", "../", `${prefix}../`, `${prefix}..`, "/", "./x"]) {
        await expect(store.list(prefixOutside)).rejects.toSatisfy((e) =>
          isPortError(e, "invalid_argument"),
        );
      }
      await expect(store.list(prefix, { limit: 0 })).rejects.toSatisfy((e) =>
        isPortError(e, "invalid_argument"),
      );
    });

    it("addresses content by hash and verifies it", async () => {
      const { store, prefix } = await setup();
      const bytes = utf8("segment bytes");
      const key = await putContentAddressed(store, prefix, bytes);
      expect(key).toBe(`${prefix}${sha256Hex(bytes)}`);
      expect(await putContentAddressed(store, prefix, bytes)).toBe(key);
      expect(await getVerified(store, key)).toEqual(bytes);
      const forged = `${prefix}${sha256Hex(utf8("other"))}`;
      await store.put(forged, bytes);
      await expect(getVerified(store, forged)).rejects.toSatisfy((e) =>
        isPortError(e, "integrity"),
      );
      await expect(getVerified(store, `${prefix}${"0".repeat(64)}`)).rejects.toSatisfy((e) =>
        isPortError(e, "not_found"),
      );
      // A segment key (`<id>.seg`) is checked as BLAKE3, not SHA-256.
      const segment = `${prefix}${blake3Hex(bytes)}.seg`;
      await store.put(segment, bytes);
      expect(await getVerified(store, segment)).toEqual(bytes);
      const sha = `${prefix}${sha256Hex(bytes)}.seg`;
      await store.put(sha, bytes);
      await expect(getVerified(store, sha)).rejects.toSatisfy((e) => isPortError(e, "integrity"));
    });

    it("does not alias the caller's buffers", async () => {
      const { store, prefix } = await setup();
      const bytes = utf8("abc");
      await store.put(`${prefix}alias`, bytes);
      bytes[0] = 0x7a;
      const read = await store.get(`${prefix}alias`);
      expect(fromUtf8(read ?? new Uint8Array())).toBe("abc");
    });
  });
}
