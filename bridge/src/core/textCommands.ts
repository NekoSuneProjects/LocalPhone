// "!command" parser for platforms without slash commands (Matrix, Stoat, Telegram, ...).
import type { Commands, Reply } from './commands.ts';
import { HELP } from './commands.ts';
import type { LinkedAccount } from './api.ts';

export interface TextCommandContext {
  account: LinkedAccount;
  displayName: string;
  /** True if this message came from the configured staff support room/channel. */
  inSupportRoom: boolean;
}

export async function handleTextCommand(cmds: Commands, line: string, ctx: TextCommandContext, prefix = '!'): Promise<Reply | null> {
  if (!line.startsWith(prefix)) return null;
  const [rawCmd, ...rest] = line.slice(prefix.length).trim().split(/\s+/);
  const cmd = rawCmd?.toLowerCase() ?? '';
  const a = ctx.account;
  switch (cmd) {
    case 'help':
    case 'phone':
      return { ok: true, text: HELP.replaceAll(/^(register|link|unlink|mynumber|text|inbox|voicemail|call|support|groups|group|hangup)/gm, `${prefix}$1`) };
    case 'register':
      return cmds.register(a, ctx.displayName, rest[0]?.toUpperCase());
    case 'link':
      return rest[0] ? cmds.link(a, rest[0]) : { ok: false, text: `Usage: ${prefix}link <code>` };
    case 'unlink':
      return cmds.unlink(a);
    case 'mynumber':
    case 'number':
      return cmds.me(a);
    case 'text':
    case 'sms':
      if (rest.length < 2) return { ok: false, text: `Usage: ${prefix}text <number> <message>` };
      return cmds.text(a, rest[0]!, rest.slice(1).join(' '));
    case 'groups':
      return cmds.groupList(a);
    case 'group': {
      // !group create <name> <number> <number>...   |   !group <id> <message>
      if (rest[0] === 'create') {
        if (rest.length < 3) return { ok: false, text: `Usage: ${prefix}group create <name> <number> [number...]` };
        return cmds.groupCreate(a, rest[1]!, rest.slice(2));
      }
      if (rest.length < 2 || !/^\d+$/.test(rest[0]!)) return { ok: false, text: `Usage: ${prefix}group <id> <message>  or  ${prefix}group create <name> <numbers...>` };
      return cmds.groupText(a, Number(rest[0]), rest.slice(1).join(' '));
    }
    case 'support':
      return rest.length ? cmds.text(a, '0', rest.join(' ')) : { ok: false, text: `Usage: ${prefix}support <message>` };
    case 'inbox':
      return cmds.inbox(a);
    case 'voicemail':
    case 'vm':
      return cmds.voicemail(a);
    case 'call': {
      if (!rest[0]) return { ok: false, text: `Usage: ${prefix}call <number>` };
      const r = await cmds.checkCall(a, rest.join(''));
      return r.ok ? { ok: true, text: `${r.text}\nVoice calls on this platform are not available yet. Use the LocalPhone app.` } : r;
    }
    case 'ticket':
    case 'tickets': {
      if (!ctx.inSupportRoom) return null;
      const sub = (cmd === 'tickets' ? 'list' : rest[0] ?? 'list').toLowerCase();
      if (sub === 'list') return cmds.tickets('list');
      const id = Number(rest[1]);
      if ((sub === 'close' || sub === 'assign') && Number.isInteger(id)) return cmds.tickets(sub, id, ctx.displayName);
      return { ok: false, text: `Usage: ${prefix}ticket list | ${prefix}ticket close <id> | ${prefix}ticket assign <id>` };
    }
    case 'reply':
      if (!ctx.inSupportRoom) return null;
      if (rest.length < 2) return { ok: false, text: `Usage: ${prefix}reply <number> <message>` };
      return cmds.supportReply(rest[0]!, rest.slice(1).join(' '), ctx.displayName);
    default:
      return null;
  }
}
