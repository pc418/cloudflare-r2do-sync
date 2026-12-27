// Serialized FakeStore states from 1.1.8 (5e748a4), not the current writer.
// Push "one\ntwo\nthree\nfour\nfive\n" as note.md, then sync fresh devices
// against that head: ordinary pull, onlyPaths ["daily/**"], and pull-only.
// A two-way pull recorded the local write time even in files.
export const released = {
  "pushed": {
    "lastSyncedHead": "01J00000000000000000000001",
    "files": {
      "note.md": {
        "h": "bd730ce8302e79285f8badd523321160eee75d1023990d6a4f9f703cae7ef184",
        "size": 24,
        "mtime": 1754000000000,
        "lines": 5
      }
    },
    "keyId": null,
    "lines": {
      "note.md": 5
    },
    "inventory": {
      "note.md": {
        "path": "note.md",
        "size": 24,
        "mtime": 1754000000000
      }
    }
  },
  "pulled": {
    "lastSyncedHead": "01J00000000000000000000001",
    "files": {
      "note.md": {
        "h": "bd730ce8302e79285f8badd523321160eee75d1023990d6a4f9f703cae7ef184",
        "size": 24,
        "mtime": 1754000500000,
        "lines": 5
      }
    },
    "keyId": null,
    "lines": {
      "note.md": 5
    },
    "inventory": {
      "note.md": {
        "path": "note.md",
        "size": 24,
        "mtime": 1754000500000
      }
    }
  },
  "limited": {
    "lastSyncedHead": "01J00000000000000000000001",
    "files": {
      "note.md": {
        "h": "bd730ce8302e79285f8badd523321160eee75d1023990d6a4f9f703cae7ef184",
        "size": 24,
        "mtime": 1754000000000,
        "lines": 5
      }
    },
    "keyId": null,
    "lines": {},
    "inventory": {}
  },
  "pullOnly": {
    "lastSyncedHead": "01J00000000000000000000001",
    "files": {
      "note.md": {
        "h": "bd730ce8302e79285f8badd523321160eee75d1023990d6a4f9f703cae7ef184",
        "size": 24,
        "mtime": 1754000000000,
        "lines": 5
      }
    },
    "keyId": null,
    "lines": {
      "note.md": 5
    }
  }
};
