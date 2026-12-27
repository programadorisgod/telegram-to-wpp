import { IWhatsAppService, type IContactSearchResult, type WhatsAppLocationPayload, type WhatsAppContactPayload } from "../ports/IWhatsAppService.js";
import type { ReplyContext } from "../ports/IMessageHandler.js";

export class WhatsAppService implements IWhatsAppService {
    private sender: string | null = null;
    private messageHandler:
        | ((to: string, message: string, replyTo?: string) => Promise<string | null>)
        | null = null;
    private editHandler:
        | ((to: string, messageId: string, newContent: string) => Promise<boolean>)
        | null = null;
    private deleteHandler:
        | ((to: string, messageId: string) => Promise<boolean>)
        | null = null;
    private locationHandler:
        | ((to: string, location: WhatsAppLocationPayload, replyTo?: string) => Promise<string | null>)
        | null = null;
    private contactVcardHandler:
        | ((to: string, contacts: WhatsAppContactPayload[], replyTo?: string) => Promise<string | null>)
        | null = null;
    private mediaHandler:
        | ((to: string, base64: string, mimetype: string, caption?: string, fileName?: string, isSticker?: boolean, replyTo?: string) => Promise<string | null>)
        | null = null;
    private mediaUrlHandler:
        | ((to: string, url: string, caption?: string, headers?: Record<string, string>) => Promise<string | null>)
        | null = null;
    private incomingMediaHandler:
        | ((base64: string, mimetype: string, sender: string, caption?: string, fileName?: string, durationSeconds?: number, isSticker?: boolean) => Promise<void>)
        | null = null;
    private searchHandler: ((query: string) => Promise<IContactSearchResult[]>) | null = null;
    private reactionHandler: ((messageId: string, emoji: string) => Promise<boolean>) | null = null;

    setSenderNumber(number: string): void {
        this.sender = number;
    }

    setMessageSender(
        handler: (to: string, message: string, replyTo?: string) => Promise<string | null>,
    ): void {
        this.messageHandler = handler;
    }

    setEditMessageSender(
        handler: (
            to: string,
            messageId: string,
            newContent: string,
        ) => Promise<boolean>,
    ): void {
        this.editHandler = handler;
    }

    setDeleteMessageSender(
        handler: (to: string, messageId: string) => Promise<boolean>,
    ): void {
        this.deleteHandler = handler;
    }

    setLocationSender(
        handler: (to: string, location: WhatsAppLocationPayload, replyTo?: string) => Promise<string | null>,
    ): void {
        this.locationHandler = handler;
    }

    setContactVcardSender(
        handler: (to: string, contacts: WhatsAppContactPayload[], replyTo?: string) => Promise<string | null>,
    ): void {
        this.contactVcardHandler = handler;
    }

    setMediaSender(
        handler: (to: string, base64: string, mimetype: string, caption?: string, fileName?: string, isSticker?: boolean, replyTo?: string) => Promise<string | null>,
    ): void {
        this.mediaHandler = handler;
    }

    setMediaUrlSender(
        handler: (to: string, url: string, caption?: string, headers?: Record<string, string>) => Promise<string | null>,
    ): void {
        this.mediaUrlHandler = handler;
    }

    setContactSearchHandler(handler: (query: string) => Promise<IContactSearchResult[]>): void {
        this.searchHandler = handler;
    }

    setReactionSender(handler: (messageId: string, emoji: string) => Promise<boolean>): void {
        this.reactionHandler = handler;
    }

    setIncomingMediaHandler(
        handler: (base64: string, mimetype: string, sender: string, caption?: string, fileName?: string, durationSeconds?: number, isSticker?: boolean, replyContext?: ReplyContext) => Promise<void>,
    ): void {
        this.incomingMediaHandler = handler;
    }

    getIncomingMediaHandler():
        | ((base64: string, mimetype: string, sender: string, caption?: string, fileName?: string, durationSeconds?: number, isSticker?: boolean, replyContext?: ReplyContext) => Promise<void>)
        | null {
        return this.incomingMediaHandler;
    }

    async sendMedia(
        to: string,
        base64: string,
        mimetype: string,
        caption?: string,
        fileName?: string,
        isSticker?: boolean,
        replyTo?: string,
    ): Promise<string | null> {
        if (this.mediaHandler) {
            return await this.mediaHandler(to, base64, mimetype, caption, fileName, isSticker, replyTo);
        }
        console.log(`[WHATSAPP MEDIA] To: ${to} type=${mimetype} caption="${caption ?? ""}" replyTo=${replyTo ?? "none"}`);
        return null;
    }

    async sendMessage(to: string, message: string, replyTo?: string): Promise<string | null> {
        if (this.messageHandler) {
            return await this.messageHandler(to, message, replyTo);
        }
        console.log(`[WHATSAPP] To: ${to} replyTo=${replyTo ?? "none"}\n${message}`);
        return null;
    }

    async sendMenu(to: string, menuText: string): Promise<string | null> {
        return this.sendMessage(to, menuText);
    }

    async editMessage(
        to: string,
        messageId: string,
        newContent: string,
    ): Promise<boolean> {
        if (this.editHandler) {
            return await this.editHandler(to, messageId, newContent);
        }
        return false;
    }

    async deleteMessage(to: string, messageId: string): Promise<boolean> {
        if (this.deleteHandler) {
            return await this.deleteHandler(to, messageId);
        }
        console.log(`[WHATSAPP DELETE] To: ${to} messageId=${messageId}`);
        return false;
    }

    async sendLocation(
        to: string,
        location: WhatsAppLocationPayload,
        replyTo?: string,
    ): Promise<string | null> {
        if (this.locationHandler) {
            return await this.locationHandler(to, location, replyTo);
        }
        console.log(`[WHATSAPP LOCATION] To: ${to} lat=${location.latitude} lng=${location.longitude}`);
        return null;
    }

    async sendContactVcard(
        to: string,
        contacts: WhatsAppContactPayload[],
        replyTo?: string,
    ): Promise<string | null> {
        if (this.contactVcardHandler) {
            return await this.contactVcardHandler(to, contacts, replyTo);
        }
        console.log(`[WHATSAPP VCARD] To: ${to} count=${contacts.length}`);
        return null;
    }

    async sendMediaFromUrl(
        to: string,
        url: string,
        caption?: string,
        headers?: Record<string, string>,
    ): Promise<string | null> {
        if (this.mediaUrlHandler) {
            return await this.mediaUrlHandler(to, url, caption, headers);
        }
        console.log(`[WHATSAPP MEDIA URL] To: ${to} url=${url} caption="${caption ?? ""}"`);
        return null;
    }

    async searchContacts(query: string): Promise<IContactSearchResult[]> {
        if (!this.searchHandler) return [];
        return this.searchHandler(query);
    }

    async sendReaction(messageId: string, emoji: string): Promise<boolean> {
        if (this.reactionHandler) {
            return await this.reactionHandler(messageId, emoji);
        }
        console.log(`[WHATSAPP REACTION] messageId=${messageId} emoji="${emoji}"`);
        return false;
    }
}
