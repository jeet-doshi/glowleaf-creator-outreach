export type Outcome = "CONFIRMED" | "DECLINED" | "NO_RESPONSE" | "ESCALATED";
export type InvState = "awaiting_reply" | "terminal";

export type EmailKind =
  | "opening"
  | "reminder"
  | "clarification"
  | "max_counter"
  | "confirmation"
  | "polite_no"
  | "closing_decline"
  | "holding_reply"
  | "answer"
  | "escalation"
  | "summary"
  | "file_problems";

export type Delivery = "pending" | "sent" | "failed" | "outbox_only" | "queued" | "suppressed";

export interface Email {
  id: string;
  to: string;
  subject: string;
  body: string;
  kind: EmailKind;
  invite_id?: string;
  created_at: string;
  delivery: Delivery;
  delivery_note?: string;
  message_id?: string;
  in_reply_to?: string;
  references?: string[];
  not_before?: string;
  sent_at?: string;
}

export interface TranscriptEntry {
  direction: "out" | "in";
  at: string;
  subject?: string;
  body: string;
  note?: string;
}

export interface Creator {
  id: string;
  name: string;
  email: string;
  standard_fee: number;
  max_fee: number;
  niche: string;
}

export interface Invitation {
  invite_id: string;
  creator: Creator;
  campaign: string;
  deliverables: string;
  post_deadline: string;
  manager_email: string;
  state: InvState;
  outcome: Outcome | null;
  agreed_fee: number | null;
  current_offer: number;
  max_counter_sent: boolean;
  clarifications_sent: number;
  reminder_sent: boolean;
  opted_out: boolean;
  escalated: boolean;
  escalation_reason?: string;
  opened_at: string;
  last_outbound_at: string;
  reminder_sent_at: string | null;
  last_inbound_at: string | null;
  last_inbound_message_id: string | null;
  thread_message_ids: string[];
  last_real_send_at: string | null;
  creator_email_count: number;
  holding_sent: boolean;
  transcript: TranscriptEntry[];
}

export interface RunEvent {
  at: string;
  type: string;
  invite_id?: string;
  detail?: string;
  data?: unknown;
}

export interface Problem {
  code: string;
  message: string;
  sheet?: string;
  row?: number;
  invite_id?: string;
  creator_id?: string;
}

export interface RunSettings {
  reminder_after_min: number;
  final_after_min: number;
  dry_run: boolean;
  send_holding_reply: boolean;
}

export interface Run {
  id: string;
  created_at: string;
  status: "in_progress" | "complete" | "invalid";
  settings: RunSettings;
  invitations: Invitation[];
  outbox: Email[];
  events: RunEvent[];
  summary_sent: boolean;
  problems?: Problem[];
  source?: string;
}

export interface Classification {
  intent: "accept" | "counter" | "decline" | "question" | "unclear";
  stated_fee: number | null;
  wants_no_more_email: boolean;
  asks_exclusivity: boolean;
  asks_content_reuse_in_ads: boolean;
  other_out_of_brief_request: string | null;
  question_topic: "deliverables" | "deadline" | "fee" | "campaign" | "other" | null;
  confidence: number;
  source?: "llm" | "heuristic";
  notes?: string[];
}
