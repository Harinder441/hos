export interface Anchor {
  quote: string;
  prefix: string;
  suffix: string;
  at?: number;
}

export interface VideoReview {
  url: string;
  version: string;
  versions: Array<{ label: string; path: string }>;
  page: PageView;
}

export interface Ask {
  q: string;
  options?: string[];
  recommend?: number;
  free?: boolean;
  value?: string;
  via?: 'page' | 'shell';
  at?: number;
  sentAt?: number;
}

export interface Page {
  id: string;
  file: string;
  topicId: string;
  chatId: string | null;
  followChatId: string | null;
  sends: number;
  asks: Record<string, Ask>;
  report: Record<string, unknown>;
  sentReport: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PageNote {
  ref: string;
  kind: 'comment' | 'feedback';
  text: string;
  anchor: Anchor | null;
  sentTo: string | null;
  sentAt: number | null;
  createdAt: number;
}

export interface PageView {
  id: string;
  file: string;
  name: string;
  topic: { id: string; title: string } | null;
  chat: { id: string; title: string | null } | null;
  follow: { id: string; title: string | null } | null;
  sends: number;
  notes: PageNote[];
  asks: Record<string, Ask>;
  report: Record<string, unknown>;
  pending: string | null;
}
