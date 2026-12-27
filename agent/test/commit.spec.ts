import { describe, it, expect } from "vitest";
import { SyncApi, type HttpClient } from "../../plugin/src/api";
import { VaultView } from "../src/vault";
import { VaultWriter } from "../src/write";
import { fakeVault, seed, testCrypto } from "./helpers";

async function fixture() {
  const vault = fakeVault();
  const crypto = await testCrypto();
  await seed(vault, crypto, { "note.md": "original" });
  const client = (http: HttpClient) => new SyncApi({ baseUrl: "https://vault.test", token: "t", http });
  let posts = 0;
  let intercept: HttpClient = vault.http;
  const view = new VaultView({
    crypto,
    api: client(vault.http),
    writeApi: client(async (url, req) => {
      if (url.endsWith("/api/commit") && ++posts === 1) return intercept(url, req);
      return vault.http(url, req);
    }),
  });
  const writer = new VaultWriter({ view, device: "agent" });
  return {
    vault, crypto, view, posts: () => posts,
    append: (http: HttpClient) => {
      intercept = http;
      return writer.seal([{ kind: "append", path: "note.md", text: "capture" }])[0];
    },
  };
}

describe("uncertain commit", () => {
  it("recognizes a committed head despite a mirror failure", async () => {
    const { vault, append, posts } = await fixture();
    const result = await append(async (url, req) => {
      const res = await vault.http(url, req);
      return { ...res, status: 500 };
    });
    expect(result.head).toBe(vault.head);
    expect(posts()).toBe(1);
  });

  it("recognizes its own ancestor after losing the response and another device committing", async () => {
    const { vault, append, posts, crypto } = await fixture();
    let saved: string | null = null;
    const result = await append(async (url, req) => {
      await vault.http(url, req);
      saved = vault.head;
      await seed(vault, crypto, { "note.md": "changed again" });
      throw new Error("lost reply");
    });
    expect(result.head).toBe(saved);
    expect(posts()).toBe(1);
  });

  it("reapplies only after a competing child proves this CAS lost", async () => {
    const { vault, append, posts, crypto, view } = await fixture();
    await append(async () => {
      await seed(vault, crypto, { "note.md": "device" });
      throw new Error("lost reply");
    });
    expect(posts()).toBe(2);
    const { files } = await view.snapshot();
    expect(new TextDecoder().decode(await view.read(files["note.md"]))).toBe("device\ncapture");
  });

  it("does not infer failure from an unchanged head, or success from a malformed reply", async () => {
    const { vault, append, posts } = await fixture();
    await expect(append(async (url, req) => vault.http(url.replace("/commit", "/head"), req)))
      .rejects.toThrow("The server did not confirm this write, so it may or may not be saved. Read the note before trying again.");
    expect(posts()).toBe(1);
  });

  it("does not trust an unauthenticated link claiming another device won", async () => {
    const { vault, append, crypto, posts } = await fixture();
    const base = vault.head;
    await expect(append(async (url, req) => {
      await vault.http(url, req);
      const id = await seed(vault, crypto, { "note.md": "device" });
      const child = vault.manifests.get(id);
      if (child === undefined) throw new Error("missing fixture");
      vault.manifests.set(id, { ...child, parent: base });
      throw new Error("lost reply");
    })).rejects.toThrow(/may or may not be saved/);
    expect(posts()).toBe(1);
  });

  it("does not reapply if the committed head cannot be checked", async () => {
    const { vault, append, posts } = await fixture();
    await expect(append(async (url, req) => {
      await vault.http(url, req);
      vault.before = async () => { throw new Error("offline"); };
      throw new Error("lost reply");
    })).rejects.toThrow(/may or may not be saved/);
    expect(posts()).toBe(1);
  });
});
