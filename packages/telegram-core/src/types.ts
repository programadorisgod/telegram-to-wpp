export interface ReplyInfo {
  text: string;
  fromName: string;
  isFromBot?: boolean;
}

export interface TelegramConfig {
  botToken: string;
  groupId: number;
  onMessage?: (text: string, fromName: string, replyTo?: ReplyInfo, messageId?: number) => void;
  onReaction?: (messageId: number, emoji: string, fromName: string) => void;
}
