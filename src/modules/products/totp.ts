import crypto from "node:crypto";
import { Types } from "mongoose";
import { DigitalStockModel } from "../../database/models/index.js";

const PERIOD = 30;
function key(): Buffer { return crypto.createHash("sha256").update(process.env.BOT_TOKEN ?? "bot-tele-gacor-local-secret").digest(); }
function decrypt(ciphertext: string): string {
  const raw=Buffer.from(ciphertext,"base64"), iv=raw.subarray(0,12), tag=raw.subarray(12,28), data=raw.subarray(28);
  const decipher=crypto.createDecipheriv("aes-256-gcm",key(),iv); decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data),decipher.final()]).toString("utf8");
}
function base32Decode(value:string):Buffer { const alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; let bits=0,buffer=0; const out:number[]=[]; for(const ch of value.replace(/=+$/,"").toUpperCase()){const n=alphabet.indexOf(ch);if(n<0)throw new Error("Invalid Base32");buffer=(buffer<<5)|n;bits+=5;if(bits>=8){bits-=8;out.push((buffer>>bits)&255);}}return Buffer.from(out); }
function generate(secret:string,epoch=Math.floor(Date.now()/1000)){const counter=Math.floor(epoch/PERIOD),msg=Buffer.alloc(8);msg.writeBigUInt64BE(BigInt(counter));const h=crypto.createHmac("sha1",base32Decode(secret)).update(msg).digest(),off=h[h.length-1]!&15;return {token:((h.readUInt32BE(off)&0x7fffffff)%1000000).toString().padStart(6,"0"),remainingSeconds:PERIOD-(epoch%PERIOD)};}
export async function getTotpForStock(stockId:string,telegramId:string){if(!Types.ObjectId.isValid(stockId))return{success:false as const,reason:"NOT_FOUND"};const stock=await DigitalStockModel.findOne({_id:stockId,status:"SOLD",soldTo:telegramId}).select("+totpSecretEncrypted").lean();if(!stock)return{success:false as const,reason:"NOT_FOUND"};if(!stock.totpSecretEncrypted||!stock.accountCode)return{success:false as const,reason:"NO_TOTP"};try{return{success:true as const,stockId:String(stock._id),accountCode:stock.accountCode,...generate(decrypt(stock.totpSecretEncrypted))};}catch{return{success:false as const,reason:"UNAVAILABLE"};}}
