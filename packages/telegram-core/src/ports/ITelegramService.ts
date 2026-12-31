export interface ITelegramService {
  sendMessage(text: string, chatId?: number, replyToMessageId?: number): Promise<number | null>;

  /** Send a photo to the Telegram group */
  sendPhoto(
    chatId: number,
    base64: string,
    caption?: string,
    replyToMessageId?: number,
  ): Promise<number | null>;

  /** Send an audio file to the Telegram group */
  sendAudio(
    chatId: number,
    base64: string,
    caption?: string,
    replyToMessageId?: number,
  ): Promise<number | null>;

  /** Send a voice note (OGG/Opus) to the Telegram group */
  sendVoice(
    chatId: number,
    base64: string,
    duration?: number,
    replyToMessageId?: number,
  ): Promise<number | null>;

  /** Send a video to the Telegram group */
  sendVideo(
    chatId: number,
    base64: string,
    caption?: string,
    replyToMessageId?: number,
  ): Promise<number | null>;

  /** Send a sticker (WebP or animated WebM) to the Telegram group */
  sendSticker(chatId: number, base64: string, replyToMessageId?: number): Promise<number | null>;

  /** Send an animation/GIF (MP4) to the Telegram group */
  sendAnimation(
    chatId: number,
    base64: string,
    caption?: string,
    replyToMessageId?: number,
  ): Promise<number | null>;

  /** Send a document/file to the Telegram group (zip, pdf, doc, etc.) */
  sendDocument(
    chatId: number,
    base64: string,
    caption?: string,
    fileName?: string,
    replyToMessageId?: number,
  ): Promise<number | null>;

  /** Send a native location pin to the Telegram group */
  sendLocation(
    chatId: number,
    latitude: number,
    longitude: number,
    replyToMessageId?: number,
  ): Promise<number | null>;

  /** Send a native venue (location pin with title and address) to the Telegram group */
  sendVenue(
    chatId: number,
    latitude: number,
    longitude: number,
    title: string,
    address: string,
    replyToMessageId?: number,
  ): Promise<number | null>;

  /** Send a native contact card to the Telegram group */
  sendContact(
    chatId: number,
    phoneNumber: string,
    firstName: string,
    lastName?: string,
    vcard?: string,
    replyToMessageId?: number,
  ): Promise<number | null>;

  /** Set, change or remove reaction on a message in the group */
  setMessageReaction(
    chatId: number,
    messageId: number,
    emoji: string,
  ): Promise<boolean>;

  /** Edit a previously sent text message in the group */
  editMessageText(
    chatId: number,
    messageId: number,
    text: string,
  ): Promise<boolean>;

  /** Edit a previously sent media caption in the group */
  editMessageCaption(
    chatId: number,
    messageId: number,
    caption: string,
  ): Promise<boolean>;

  /** Delete a previously sent message in the group */
  deleteMessage(
    chatId: number,
    messageId: number,
  ): Promise<boolean>;

  /** Sync known group admins/users from Telegram */
  syncGroupUsers?(): Promise<number>;
}
