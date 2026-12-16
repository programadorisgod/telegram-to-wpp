export interface ITelegramService {
  sendMessage(text: string, chatId?: number): Promise<number | null>;

  /** Send a photo to the Telegram group */
  sendPhoto(
    chatId: number,
    base64: string,
    caption?: string,
  ): Promise<number | null>;

  /** Send an audio file to the Telegram group */
  sendAudio(
    chatId: number,
    base64: string,
    caption?: string,
  ): Promise<number | null>;

  /** Send a voice note (OGG/Opus) to the Telegram group */
  sendVoice(
    chatId: number,
    base64: string,
    duration?: number,
  ): Promise<number | null>;

  /** Send a video to the Telegram group */
  sendVideo(
    chatId: number,
    base64: string,
    caption?: string,
  ): Promise<number | null>;

  /** Send a sticker (WebP) to the Telegram group */
  sendSticker(chatId: number, base64: string): Promise<number | null>;

  /** Send a document/file to the Telegram group (zip, pdf, doc, etc.) */
  sendDocument(
    chatId: number,
    base64: string,
    caption?: string,
    fileName?: string,
  ): Promise<number | null>;

  /** Set, change or remove reaction on a message in the group */
  setMessageReaction(
    chatId: number,
    messageId: number,
    emoji: string,
  ): Promise<boolean>;

  /** Sync known group admins/users from Telegram */
  syncGroupUsers?(): Promise<number>;
}
