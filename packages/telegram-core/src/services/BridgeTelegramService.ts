import { ITelegramService } from "../ports/ITelegramService";
import { TelegramClient } from "../client/TelegramClient";

export class BridgeTelegramService implements ITelegramService {
  constructor(private client: TelegramClient) {}

  async sendMessage(text: string, chatId?: number): Promise<number | null> {
    return await this.client.sendMessage(text, chatId);
  }

  async sendPhoto(
    chatId: number,
    base64: string,
    caption?: string,
  ): Promise<number | null> {
    return await this.client.sendPhoto(chatId, base64, caption);
  }

  async sendAudio(
    chatId: number,
    base64: string,
    caption?: string,
  ): Promise<number | null> {
    return await this.client.sendAudio(chatId, base64, caption);
  }

  async sendVoice(
    chatId: number,
    base64: string,
    duration?: number,
  ): Promise<number | null> {
    return await this.client.sendVoice(chatId, base64, duration);
  }

  async sendVideo(
    chatId: number,
    base64: string,
    caption?: string,
  ): Promise<number | null> {
    return await this.client.sendVideo(chatId, base64, caption);
  }

  async sendSticker(chatId: number, base64: string): Promise<number | null> {
    return await this.client.sendSticker(chatId, base64);
  }

  async sendDocument(
    chatId: number,
    base64: string,
    caption?: string,
    fileName?: string,
  ): Promise<number | null> {
    return await this.client.sendDocument(chatId, base64, caption, fileName);
  }

  async setMessageReaction(
    chatId: number,
    messageId: number,
    emoji: string,
  ): Promise<boolean> {
    return await this.client.setMessageReaction(chatId, messageId, emoji);
  }

  async syncGroupUsers(): Promise<number> {
    return await this.client.syncGroupUsers();
  }
}
