import {
  Bot,
  Brain,
  Database,
  Folder,
  GitBranch,
  Globe,
  MessageSquare,
  Orbit,
  Search,
  Server,
  Sparkles,
  SquareTerminal,
  type LucideIcon,
} from 'lucide-react';

const SERVER_ICONS: ReadonlyArray<[RegExp, LucideIcon]> = [
  [/git/i, GitBranch],
  [/postgres|supabase|sql|mongo|redis|database|\bdb\b/i, Database],
  [/file|\bfs\b|drive/i, Folder],
  [/browser|playwright|puppeteer|chrome|fetch|http/i, Globe],
  [/slack|discord|telegram|mail|chat/i, MessageSquare],
  [/memory|thinking/i, Brain],
  [/search|docs|context7/i, Search],
  [/shell|terminal|command/i, SquareTerminal],
];

/** Icon guessed from the server name; unknown servers get a generic one. */
export function serverIcon(serverName: string): LucideIcon {
  return SERVER_ICONS.find(([pattern]) => pattern.test(serverName))?.[1] ?? Server;
}

/** Works for both provider ids (`claude-code`) and display labels (`OpenAI Codex`). */
export function agentIcon(agent: string): LucideIcon {
  if (/claude/i.test(agent)) {
    return Sparkles;
  }
  if (/codex/i.test(agent)) {
    return SquareTerminal;
  }
  return /antigravity/i.test(agent) ? Orbit : Bot;
}
