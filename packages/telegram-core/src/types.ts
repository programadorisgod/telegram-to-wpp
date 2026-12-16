export interface ReplyInfo {
  text: string;
  fromName: string;
  isFromBot?: boolean;
}

export interface TelegramUserInfo {
  id: number;
  firstName: string;
  lastName?: string;
  username?: string;
}

export interface TelegramConfig {
  botToken: string;
  groupId: number;
  onMessage?: (text: string, fromName: string, replyTo?: ReplyInfo, messageId?: number) => void;
  onReaction?: (messageId: number, emoji: string, fromName: string) => void;
  onUserSeen?: (user: TelegramUserInfo) => void;
}
