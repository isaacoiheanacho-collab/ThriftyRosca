(function(){
"use strict";
const panel=document.getElementById("thrifty-chat-panel");
const launcher=document.getElementById("thrifty-chat-launcher");
if(!panel||!launcher)return;
const messagesEl=panel.querySelector(".tc-messages");
const form=panel.querySelector(".tc-compose");
const input=panel.querySelector("#tc-input");
const send=panel.querySelector(".tc-send");
const status=panel.querySelector(".tc-status");
const history=[];
let busy=false;
function addMessage(role,content){
 const node=document.createElement("div");node.className="tc-msg "+role;node.textContent=content;
 messagesEl.appendChild(node);messagesEl.scrollTop=messagesEl.scrollHeight;
}
function setBusy(value){busy=value;send.disabled=value;input.disabled=value;send.textContent=value?"…":"Send";status.textContent=value?"Thinking…":"";}
function openPanel(){panel.classList.add("tc-open");launcher.setAttribute("aria-expanded","true");input.focus();}
function closePanel(){panel.classList.remove("tc-open");launcher.setAttribute("aria-expanded","false");launcher.focus();}
launcher.addEventListener("click",()=>panel.classList.contains("tc-open")?closePanel():openPanel());
panel.querySelector(".tc-close").addEventListener("click",closePanel);
async function ask(text){
 const prompt=String(text||"").trim();if(!prompt||busy)return;
 addMessage("user",prompt);history.push({role:"user",content:prompt});input.value="";setBusy(true);
 try{
  const response=await fetch("/api/chat",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({messages:history.slice(-12)})});
  const data=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error(data.error||"The assistant is temporarily unavailable.");
  const reply=String(data.reply||"").trim();if(!reply)throw new Error("The assistant returned an empty response.");
  history.push({role:"assistant",content:reply});addMessage("assistant",reply);
 }catch(error){addMessage("assistant",error.message||"I could not connect just now. Please try again.");}
 finally{setBusy(false);input.focus();}
}
form.addEventListener("submit",(event)=>{event.preventDefault();ask(input.value);});
panel.querySelectorAll("[data-prompt]").forEach(button=>button.addEventListener("click",()=>ask(button.getAttribute("data-prompt"))));
panel.querySelector(".tc-follow-toggle").addEventListener("click",()=>{
 const follow=panel.querySelector(".tc-follow-form");follow.classList.toggle("tc-show");
});
panel.querySelector(".tc-follow-form").addEventListener("submit",async(event)=>{
 event.preventDefault();const follow=event.currentTarget;const button=follow.querySelector("button");const note=follow.querySelector(".tc-follow-note");
 button.disabled=true;note.textContent="Sending…";
 const values=Object.fromEntries(new FormData(follow).entries());
 try{
  const subject=encodeURIComponent("Thrifty ROSCA — follow-up request");
  const body=encodeURIComponent("Hello Thrifty ROSCA,\n\nPlease follow up with me about the following property tier.\n\nName: "+values.name+"\nEmail: "+values.email+"\nProperty tier: "+values.tier+"\n\nPlease add the organisation's official contact email in the recipient field before sending.");
  window.location.href="mailto:?subject="+subject+"&body="+body;
  note.textContent="Your email app should open with your details pre-filled. Add Thrifty ROSCA's official contact email before sending; your request is not submitted until you send the email.";
 }catch(error){note.textContent="Could not open your email app. Please try again.";}
 finally{button.disabled=false;}
});
addMessage("assistant","Hello! I’m the Thrifty ROSCA information assistant. I can explain the published model, tiers and cohort process. What would you like to know?");
})();
