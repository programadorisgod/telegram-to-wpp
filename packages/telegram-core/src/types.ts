export interface ReplyInfo {
  messageId?: number;
  text: string;
  fromName: string;
  isFromBot?: boolean;
}

export interface TelegramLocationInfo {
  latitude: number;
  longitude: number;
  title?: string;
  address?: string;
  isLive?: boolean;
}

export interface TelegramContactInfo {
  phoneNumber: string;
  firstName: string;
  lastName?: string;
  vcard?: string;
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
  onEditedMessage?: (text: string, fromName: string, messageId: number, isMediaCaption: boolean) => void;
  onLocation?: (location: TelegramLocationInfo, fromName: string, replyTo?: ReplyInfo, messageId?: number) => void;
  onContact?: (contact: TelegramContactInfo, fromName: string, replyTo?: ReplyInfo, messageId?: number) => void;
  onReaction?: (messageId: number, emoji: string, fromName: string) => void;
  onUserSeen?: (user: TelegramUserInfo) => void;
}
