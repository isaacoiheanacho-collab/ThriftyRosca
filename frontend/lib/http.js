function send(res,status,data){res.setHeader("Cache-Control","no-store");res.setHeader("X-Content-Type-Options","nosniff");return res.status(status).json(data);}
function method(req,res,allowed){if(!allowed.includes(req.method)){res.setHeader("Allow",allowed.join(", "));send(res,405,{error:"Method not allowed"});return false;}return true;}
function originOk(req){const origin=req.headers.origin;if(!origin)return true;const host=req.headers["x-forwarded-host"]||req.headers.host;return !!host&&new URL(origin).host===String(host).split(",")[0].trim();}
function bandForIncome(n){if(n>=3627)return "top";if(n>=2748)return "middle";if(n>=2129)return "entry";return null;}
module.exports={send,method,originOk,bandForIncome};