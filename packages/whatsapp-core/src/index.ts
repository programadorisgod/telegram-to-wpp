export {
  IWhatsAppService,
  type IContactSearchResult,
  type WhatsAppLocationPayload,
  type WhatsAppContactPayload,
} from "./ports/IWhatsAppService.js";
export { IMessageHandler, type ReplyContext } from "./ports/IMessageHandler.js";
export type { WhatsAppConfig } from "./types.js";
export { WahaClient, type QrStatus } from "./client/WahaClient.js";
export { WhatsAppService } from "./services/WhatsAppService.js";
export { parseVcard, parseVcards, type ParsedVcardContact } from "./utils/vcard.js";
