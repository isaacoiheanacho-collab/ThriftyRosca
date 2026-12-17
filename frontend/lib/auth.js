const crypto=require("crypto");
const COOKIE="thrifty_admin";
function secret(){if(!process.env.ADMIN_SESSION_SECRET||process.env.ADMIN_SESSION_SECRET.length<32)throw new Error("ADMIN_SESSION_SECRET must be at least 32 characters");return process.env.ADMIN_SESSION_SECRET;}
function b64(v){return Buffer.from(v).toString("base64url");}
function sign(payload){const body=b64(JSON.stringify(payload));const mac=crypto.createHmac("sha256",secret()).update(body).digest("base64url");return body+"."+mac;}
function verify(token){try{const [body,mac]=String(token||"").split(".");const expected=crypto.createHmac("sha256",secret()).update(body).digest();const got=Buffer.from(mac,"base64url");if(got.length!==expected.length||!crypto.timingSafeEqual(got,expected))return null;const p=JSON.parse(Buffer.from(body,"base64url").toString());return p.exp>Date.now()?p:null;}catch{return null;}}
function cookieHeader(value,maxAge){return COOKIE+"="+value+"; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age="+maxAge;}
function session(req){const raw=req.headers.cookie||"";const m=raw.split(";").map(x=>x.trim()).find(x=>x.startsWith(COOKIE+"="));return m?verify(decodeURIComponent(m.slice(COOKIE.length+1))):null;}
function hashPassword(password){return new Promise((resolve,reject)=>{const salt=crypto.randomBytes(16);crypto.scrypt(password,salt,64,{N:16384,r:8,p:1},(e,key)=>e?reject(e):resolve("scrypt$16384$"+salt.toString("hex")+"$"+key.toString("hex")));});}
function checkPassword(password,stored){return new Promise(resolve=>{try{const [kind,n,saltHex,keyHex]=stored.split("$");if(kind!=="scrypt"||n!=="16384")return resolve(false);crypto.scrypt(password,Buffer.from(saltHex,"hex"),64,{N:16384,r:8,p:1},(e,key)=>resolve(!e&&crypto.timingSafeEqual(key,Buffer.from(keyHex,"hex"))));}catch{resolve(false);}});}
module.exports={sign,session,cookieHeader,hashPassword,checkPassword};