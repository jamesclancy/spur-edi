# Local folders

## localdir {#localdir}

Inbound and outbound, for development only. Use `localdir` to drop test files into a folder on
your machine and to see what a route sends, without any server. It is never deployed: the `aws`
worker and API do not register the type, so a channel of this type cannot run in AWS. Settings:
[inbound](../reference/channels/localdir.md#localdir-in),
[outbound](../reference/channels/localdir.md#localdir-out).

### Typical setups

- Inbound: `folder` is an absolute path. The local worker watches the folder and receives a file
  once it has stopped growing; a rescan every 30 seconds catches what the file system's change
  events miss, and the channel can also be polled on a schedule like any other. `moveTo` is
  relative to the watched folder and must differ from it.
- Outbound: `folder` is where files are written. Each file is written under a temporary name
  (`.<name>.spur-tmp`) and renamed when it is complete, so a reader never sees half a file.

```json localdir in
{
  "folder": "/home/dev/spur-drop/in",
  "minAgeSeconds": 0,
  "postAction": "move",
  "moveTo": "done"
}
```

```json localdir out
{
  "folder": "/home/dev/spur-drop/out"
}
```

### Secrets

This type has no secret fields.

### Local twin

The type is its own local twin: a folder on the machine that runs the worker. Under runtime `aws`
there is no `localdir`; use `s3` or `sftp` for the same setup.
