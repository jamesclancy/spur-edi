import {
  type ImapClient,
  imapSession,
  type MailboxConnect,
  type MailboxConnectOptions,
} from '../src/local/twins/mailbox.ts';
import type { MailpitClient, MailpitClientOptions } from '../src/local/twins/smtp.ts';

/** An IMAP command answered `NO`, as imapflow throws it: with the response code, if any. */
function answeredNo(code: string | undefined): Error {
  return Object.assign(new Error('Command failed'), {
    responseStatus: 'NO',
    ...(code === undefined ? {} : { serverResponseCode: code }),
  });
}

/**
 * An in-memory GreenMail behind the real `imapSession`: mailboxes of raw messages per user, and
 * every connection's options. Like GreenMail, a `SELECT` of a missing mailbox is a plain `NO`.
 */
export class MemoryGreenMail {
  readonly boxes = new Map<string, Buffer[]>();
  readonly connections: MailboxConnectOptions[] = [];
  /** Makes the next connection fail with this error. */
  failNext: unknown;
  /** The response code of a `SELECT` of a missing mailbox; none, as GreenMail answers. */
  missingCode: string | undefined;
  /** Mailboxes that exist and are listed, whose `SELECT` the server refuses with a plain `NO`. */
  readonly refused = new Set<string>();
  /** How many `LIST` commands were sent. */
  lists = 0;

  readonly users: Record<string, string>;

  constructor(users: Record<string, string> = { spur: 'mail-pass' }) {
    this.users = users;
    for (const user of Object.keys(users)) this.boxes.set(`${user}/INBOX`, []);
  }

  box(user: string, mailbox = 'INBOX'): Buffer[] | undefined {
    return this.boxes.get(`${user}/${mailbox}`);
  }

  readonly connect: MailboxConnect = async (options) => {
    this.connections.push(options);
    if (this.failNext !== undefined) {
      const error = this.failNext;
      this.failNext = undefined;
      throw error;
    }
    if (this.users[options.user] !== options.pass) {
      throw Object.assign(new Error('Authentication failed'), { authenticationFailed: true });
    }
    const user = options.user;
    const key = (mailbox: string) => `${user}/${mailbox}`;
    let selected: string | undefined;
    const client: ImapClient = {
      mailboxOpen: async (mailbox) => {
        const box = this.boxes.get(key(mailbox));
        if (box === undefined) throw answeredNo(this.missingCode);
        if (this.refused.has(mailbox)) throw answeredNo(undefined);
        selected = mailbox;
        return { exists: box.length };
      },
      list: async () => {
        this.lists++;
        return [...this.boxes.keys()]
          .filter((k) => k.startsWith(`${user}/`))
          .map((k) => ({
            path: k.slice(user.length + 1),
            delimiter: '/',
            flags: new Set<string>(),
          }));
      },
      mailboxCreate: async (mailbox) => {
        this.boxes.set(key(mailbox), []);
      },
      append: async (mailbox, raw) => {
        const box = this.boxes.get(key(mailbox));
        if (box === undefined) throw answeredNo('TRYCREATE');
        box.push(raw);
        return { destination: mailbox };
      },
      messageDelete: async () => {
        if (selected !== undefined) this.boxes.get(key(selected))?.splice(0);
        return true;
      },
      logout: async () => {},
      close: () => {},
    };
    return imapSession(client);
  };
}

export interface StoredMail {
  id: string;
  to: string[];
  created: string;
  attachments: { fileName: string; bytes: string }[];
}

/** An in-memory Mailpit API: its messages, and the options each client was made with. */
export class MemoryMailpit {
  readonly messages: StoredMail[] = [];
  readonly clients: MailpitClientOptions[] = [];
  readonly deletes: string[][] = [];
  failing = false;
  private next = 0;

  send(to: string[], attachments: [string, string][]): string {
    const id = `m${++this.next}`;
    this.messages.push({
      id,
      to,
      created: `2026-12-24T10:00:${String(this.next).padStart(2, '0')}Z`,
      attachments: attachments.map(([fileName, bytes]) => ({ fileName, bytes })),
    });
    return id;
  }

  readonly client = (options: MailpitClientOptions): MailpitClient => {
    this.clients.push(options);
    const find = (id: string) => {
      const m = this.messages.find((x) => x.id === id);
      if (m === undefined || this.failing) throw new Error('status 404 for m@x.example');
      return m;
    };
    return {
      search: async (address) => {
        if (this.failing) throw new Error(`status 500 for ${address}`);
        // Mailpit's `to:` also matches Cc; the newest come first.
        return this.messages
          .filter((m) => m.to.some((t) => t.toLowerCase().includes(address)))
          .map((m) => ({ id: m.id, to: m.to, created: m.created }))
          .reverse();
      },
      attachments: async (id) =>
        find(id).attachments.map((a, i) => ({ partId: String(i + 2), fileName: a.fileName })),
      part: async (id, partId) => {
        const a = find(id).attachments[Number(partId) - 2];
        if (a === undefined) throw new Error('no part');
        return Buffer.from(a.bytes);
      },
      delete: async (ids) => {
        this.deletes.push([...ids]);
        for (const id of ids) {
          const i = this.messages.findIndex((m) => m.id === id);
          if (i >= 0) this.messages.splice(i, 1);
        }
      },
    };
  };
}
