export interface IContactSearchResult {
  id: string;
  name: string;
  number: string;
  pushname?: string;
}

export interface WhatsAppLocationPayload {
  latitude: number;
  longitude: number;
  title?: string;
  address?: string;
  url?: string;
  isLive?: boolean;
}

export interface WhatsAppContactPayload {
  fullName: string;
  phoneNumber: string;
  organization?: string;
  email?: string;
  vcard?: string;
}

export interface IWhatsAppService {
  sendMessage(to: string, message: string, replyTo?: string): Promise<string | null>;
  sendMenu(to: string, menuText: string): Promise<string | null>;
  editMessage(to: string, messageId: string, newContent: string): Promise<boolean>;
  deleteMessage(to: string, messageId: string): Promise<boolean>;

  /** Send a location pin to a WhatsApp user */
  sendLocation(
    to: string,
    location: WhatsAppLocationPayload,
    replyTo?: string,
  ): Promise<string | null>;

  /** Send one or more contact vCards to a WhatsApp user */
  sendContactVcard(
    to: string,
    contacts: WhatsAppContactPayload[],
    replyTo?: string,
  ): Promise<string | null>;

  /** Send a media file (photo/audio/video/document/sticker) to a WhatsApp user */
  sendMedia(
    to: string,
    base64: string,
    mimetype: string,
    caption?: string,
    fileName?: string,
    isSticker?: boolean,
    replyTo?: string,
  ): Promise<string | null>;

  /** Send media from a public URL (avoids base64 size limits) */
  sendMediaFromUrl(
    to: string,
    url: string,
    caption?: string,
    headers?: Record<string, string>,
  ): Promise<string | null>;

  /** Buscar contactos de WhatsApp por nombre/número */
  searchContacts(query: string): Promise<IContactSearchResult[]>;

  /** Reaccionar a un mensaje con un emoji */
  sendReaction(messageId: string, emoji: string): Promise<boolean>;
}
