import { ITelegramService } from "../ports/ITelegramService";
import { TelegramClient } from "../client/TelegramClient";

export class BridgeTelegramService implements ITelegramService {
  constructor(private client: TelegramClient) {}

  async sendMessage(text: string, chatId?: number, replyToMessageId?: number): Promise<number | null> {
    return await this.client.sendMessage(text, chatId, replyToMessageId);
  }

  async sendPhoto(
    chatId: number,
    base64: string,
    caption?: string,
    replyToMessageId?: number,
  ): Promise<number | null> {
    return await this.client.sendPhoto(chatId, base64, caption, replyToMessageId);
  }

  async sendAudio(
    chatId: number,
    base64: string,
    caption?: string,
    replyToMessageId?: number,
  ): Promise<number | null> {
    return await this.client.sendAudio(chatId, base64, caption, replyToMessageId);
  }

  async sendVoice(
    chatId: number,
    base64: string,
    duration?: number,
    replyToMessageId?: number,
  ): Promise<number | null> {
    return await this.client.sendVoice(chatId, base64, duration, replyToMessageId);
  }

  async sendVideo(
    chatId: number,
    base64: string,
    caption?: string,
    replyToMessageId?: number,
  ): Promise<number | null> {
    return await this.client.sendVideo(chatId, base64, caption, replyToMessageId);
  }

  async sendSticker(chatId: number, base64: string, replyToMessageId?: number): Promise<number | null> {
    return await this.client.sendSticker(chatId, base64, replyToMessageId);
  }

  async sendAnimation(
    chatId: number,
    base64: string,
    caption?: string,
    replyToMessageId?: number,
  ): Promise<number | null> {
    return await this.client.sendAnimation(chatId, base64, caption, replyToMessageId);
  }

  async sendDocument(
    chatId: number,
    base64: string,
    caption?: string,
    fileName?: string,
    replyToMessageId?: number,
  ): Promise<number | null> {
    return await this.client.sendDocument(chatId, base64, caption, fileName, replyToMessageId);
  }

  async sendLocation(
    chatId: number,
    latitude: number,
    longitude: number,
    replyToMessageId?: number,
  ): Promise<number | null> {
    return await this.client.sendLocation(chatId, latitude, longitude, replyToMessageId);
  }

  async sendVenue(
    chatId: number,
    latitude: number,
    longitude: number,
    title: string,
    address: string,
    replyToMessageId?: number,
  ): Promise<number | null> {
    return await this.client.sendVenue(chatId, latitude, longitude, title, address, replyToMessageId);
  }

  async sendContact(
    chatId: number,
    phoneNumber: string,
    firstName: string,
    lastName?: string,
    vcard?: string,
    replyToMessageId?: number,
  ): Promise<number | null> {
    return await this.client.sendContact(chatId, phoneNumber, firstName, lastName, vcard, replyToMessageId);
  }

  async setMessageReaction(
    chatId: number,
    messageId: number,
    emoji: string,
  ): Promise<boolean> {
    return await this.client.setMessageReaction(chatId, messageId, emoji);
  }

  async editMessageText(
    chatId: number,
    messageId: number,
    text: string,
  ): Promise<boolean> {
    return await this.client.editMessageText(chatId, messageId, text);
  }

  async editMessageCaption(
    chatId: number,
    messageId: number,
    caption: string,
  ): Promise<boolean> {
    return await this.client.editMessageCaption(chatId, messageId, caption);
  }

  async deleteMessage(
    chatId: number,
    messageId: number,
  ): Promise<boolean> {
    return await this.client.deleteMessage(chatId, messageId);
  }

  async syncGroupUsers(): Promise<number> {
    return await this.client.syncGroupUsers();
  }
}
