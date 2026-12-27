export interface ReplyContext {
  /** The quoted WhatsApp message ID or stanza ID, if available */
  id?: string;
  text: string;
  /** The sender ID of the original message (e.g. phone number) */
  from?: string;
}

export interface IMessageHandler {
  handle(text: string, sender: string, replyContext?: ReplyContext, messageId?: string): Promise<void>;
}
