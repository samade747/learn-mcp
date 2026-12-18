# Step 15: Events — Roman Urdu mein line by line samjhaiye

Yeh file `step-15-events/README.md` ki har line ko aasaan Roman Urdu mein samjhati hai, taake aap class mein students ko line by line parha saken. Har hissay mein pehle **asal English line** di gayi hai (quote mein), phir uske neeche **"Samjhaiye:"** mein uska matlab Roman Urdu mein. Aakhir mein har prompt ko bhi jumla ba jumla (sentence by sentence) khola gaya hai.

> Note: Technical words (jaise *event*, *queue*, *webhook*, *tenant*) English mein hi rakhe gaye hain, kyunke students ko code aur docs mein yahi words milenge. Unka matlab pehli dafa aate hi samjha diya gaya hai.

---

## 0. Pehle poori tasveer (Big picture) — 1 minute mein

Abhi tak hamara MCP server sirf tab bolta tha jab AI (model) usse kuch **poochta** tha. Jaise aap dukaan par jaa kar baar baar poochein "koi naya order aaya?" — isay **polling** kehte hain.

Step 15 mein hum server ko yeh taaqat dete hain ke jab kuch ho (naya order aaye, ya mahine ki sale target paar kar le) to server **khud** client ko bata de. Isay **Event** kehte hain. Jaise WhatsApp notification: aapko baar baar app kholna nahi parta, message khud aa jaata hai.

Is step mein do events banenge:
1. `order.created` — jab naya order bane.
2. `sales.threshold_reached` — jab mahine ki total sale ek had (threshold) paar kar le.

Aur jo client (Claude ya ChatGPT) abhi Events support nahi karta, uske liye ek simple tool `list_recent_events` banega jo haal hi ke events ki list de de.

---

## 1. Title aur summary

> # Step 15: Events

**Samjhaiye:** Yeh step number 15 hai aur iska topic "Events" hai, yani server ki taraf se aane wali khabrein (notifications).

> Let the server tell the client when something happens, such as a new order or a crossed threshold, using the MCP Events extension.

**Samjhaiye:** Is step mein hum server ko is qabil banayenge ke jab bhi koi khaas cheez ho — jaise naya order aa jaye, ya sale kisi had (threshold) ko paar kar jaye — to server khud client ko bata de. Yeh kaam MCP ki "Events extension" ke zariye hoga. *Extension* ka matlab hai MCP ke basic protocol ke upar ek izafi feature.

---

## 2. Stockroom ki maang (client ka business reason)

> 🏬 **Stockroom's ask:** Managers want to hear when something happens (a new order, a monthly target crossed) instead of asking every hour.

**Samjhaiye:** Stockroom hamara farzi (fictional) client hai. Uske managers chahte hain ke jab kuch ho — naya order aaye ya mahine ka target poora ho — to unhe khud pata chal jaye. Woh har ghante baar baar poochna nahi chahte.

> Stockroom wants events that the AI apps its customers use can react to.

**Samjhaiye:** Stockroom chahta hai ke yeh events aise hon ke uske customers jo AI apps (Claude, ChatGPT waghaira) use karte hain, woh in events ko dekh kar khud koi kaam shuru kar saken. Yani event sirf khabar na ho, balke action ka trigger bhi ban sake.

---

## 3. Client support wala note

> **Note:** Events (`io.modelcontextprotocol/events`) is a Beta extension with three ways to deliver an event: the client polls, the server pushes, or the server calls a webhook.

**Samjhaiye:** Events extension ka official naam `io.modelcontextprotocol/events` hai, aur yeh abhi **Beta** hai, yani abhi bhi ban raha hai aur badal sakta hai. Event pohanchane ke teen tareeqe hain:
- **Poll:** client khud baar baar pooche "koi naya event?"
- **Push:** server khud client ko event bhej de.
- **Webhook:** server kisi URL (web address) par HTTP request bhej kar event de. Jaise kisi doosre system ka "doorbell" bajana.

> MCP's maintainers say they don't yet know which will win, so plan for all three.

**Samjhaiye:** MCP banane walon ko khud abhi nahi pata ke in teeno mein se aakhir kaunsa tareeqa sab se zyada chalega. Is liye hamein teeno ke liye tayyar rehna hai.

> As of November 2026 the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) lists no Events support in Claude yet and webhook-only support in ChatGPT.

**Samjhaiye:** November 2026 tak ki "client support matrix" (ek table jo batata hai kaunsa client kaunsa feature support karta hai) ke mutabiq Claude abhi Events support nahi karta, aur ChatGPT sirf webhook wala tareeqa support karta hai.

> Check it before you test, and keep the `list_recent_events` fallback.

**Samjhaiye:** Test karne se pehle yeh table dobara check kar lein, kyunke support badalti rehti hai. Aur `list_recent_events` wala **fallback** tool zaroor rakhein. *Fallback* ka matlab hai "agar asal tareeqa kaam na kare to doosra rasta".

---

## 4. Learn first (pehle yeh parhein)

> This bootcamp is the hands-on companion to [The AI Agent Factory](https://agentfactory.panaversity.org/). Study these lessons from the book **before** you start building this step:

**Samjhaiye:** Yeh bootcamp "The AI Agent Factory" kitaab ka practical saathi hai. Kitaab theory sikhati hai, bootcamp mein hum bana kar seekhte hain. Is step ko shuru karne se **pehle** neeche diye gaye lessons parh lein.

> **Note:** The book doesn't cover the Events extension yet (the Chapter 20 field guide F0 lists it as "Not covered").

**Samjhaiye:** Kitaab mein abhi Events extension par koi lesson nahi hai. Chapter 20 ki field guide (F0) mein likha hai "Not covered", yani is par abhi nahi likha gaya.

> The lessons below are the nearest background. Rely on the MCP Events docs for the extension itself.

**Samjhaiye:** Neeche wale lessons is topic ke sab se qareeb ki background dete hain. Events extension ki asal tafseel ke liye MCP ki official Events docs par bharosa karein.

> - Field guide: change notifications (`subscriptions/listen`, `listChanged`). How servers tell clients that something changed, and the core-MCP mechanism Events builds beyond.

**Samjhaiye:** Is lesson mein yeh hai ke basic MCP mein server client ko kaise batata hai ke kuch badal gaya (jaise tools ki list badal gayi). Events isi idea ko aagay le kar jaata hai, business ki khabron tak.

> - 20.14 How does a program sign in with no person? Work that runs without a person watching, the setting where events matter most.

**Samjhaiye:** Yeh lesson batata hai ke jab koi insaan saamne na baitha ho aur program khud chal raha ho, to woh kaise sign in karta hai. Events sab se zyada aise hi kaam mein kaam aate hain, jahan koi dekh nahi raha hota.

> - 17.7 What if a record tells the AI what to do? What an event payload may and may not carry.

**Samjhaiye:** Yeh lesson khatre ke baare mein hai: agar database ke kisi record mein aisi text ho jo AI ko hukum de ("sab data delete kar do"), to kya hoga? Is se hum seekhte hain ke event ke **payload** (event ke andar jo data jaata hai) mein kya bhejna theek hai aur kya nahi.

> - 20.1 What is an MCP extension? Where Events sits among the MCP extensions.

**Samjhaiye:** MCP extension kya hoti hai, aur Events baqi extensions (jaise Apps, Tasks, Skills) ke darmiyan kahan fit hota hai.

> **Official docs.** Keep these open while you build:

**Samjhaiye:** Kaam karte waqt yeh official documents khule rakhein.

> - MCP: Events. How clients subscribe and servers emit events.

**Samjhaiye:** Client events ke liye kaise **subscribe** karta hai (yani "mujhe yeh khabar chahiye" kehta hai) aur server events kaise **emit** karta hai (yani bhejta hai).

> - Extensions client support matrix. Current Claude and ChatGPT support.

**Samjhaiye:** Yeh table batata hai ke abhi Claude aur ChatGPT kaunsi extension support karte hain.

> - Cloudflare Queues. Publishing events without blocking a tool call.

**Samjhaiye:** Cloudflare Queues (jo humne step 12 mein seekhi) ke zariye events bhejenge, taake tool call ruke nahi. *Queue* ek line ki tarah hai: kaam line mein daal do, baad mein ek ek kar ke hota rahega.

---

## 5. Why this step matters (yeh step kyun zaroori hai)

> Up to now, the model only learns things when it asks.

**Samjhaiye:** Abhi tak AI ko koi baat tab hi pata chalti thi jab woh khud poochta tha.

> Events let the server push meaningful changes, which opens the door to agents that react to the business instead of waiting to be prompted.

**Samjhaiye:** Events ke zariye server khud ahem tabdeeliyan bhej sakta hai. Is se aise AI agents ban sakte hain jo business mein jo ho raha hai us par khud react karein, bajaye is ke ke koi insaan unhe prompt de tab woh kuch karein.

---

## 6. Is technology ka MCP server mein kya kaam: The MCP Events extension

> - **What it is.** Events is the MCP extension for server-initiated notifications about things that happen in the business, such as a new order or a crossed threshold.

**Samjhaiye:** Yeh kya hai? Events MCP ki woh extension hai jis mein **server khud pehal karta hai** aur business mein hone wali cheezon ki khabar deta hai, jaise naya order ya had paar hona.

> - **Why an MCP server uses it.** Until now the model only learned something when it asked. Events let your server tell the client when something changes, which opens the way to agents that react to the business instead of waiting for a prompt.

**Samjhaiye:** MCP server ise kyun use karta hai? Kyunke pehle model sirf pooch kar seekhta tha. Ab server khud bata sakta hai ke kuch badla hai, aur agent business par khud react kar sakta hai.

> - **What it solves.** Polling (the model calling a tool again and again to see if anything changed) and missed changes.

**Samjhaiye:** Yeh kaunsa masla hal karta hai? Do masle:
1. **Polling** — model ka baar baar tool chala kar dekhna ke kuch badla ya nahi. Yeh waqt aur paisa dono zaya karta hai.
2. **Missed changes** — koi tabdeeli ho gayi aur kisi ko pata hi nahi chala.

> - **Alternatives.** Polling tools, webhooks to other systems, or notifications outside MCP such as email or Slack. Core MCP's list-changed notifications only cover changes to tool or resource lists, not business events.

**Samjhaiye:** Iske ilawa aur kya raaste hain? Polling wale tools, doosre systems ko webhooks, ya MCP se bahar notifications jaise email ya Slack. Basic MCP mein jo "list-changed" notifications hain, woh sirf yeh batati hain ke tools ya resources ki list badli hai — business ki khabrein (jaise naya order) nahi.

> **In the Agent Factory Stack.** Events are part of the stack's protocol layer: open MCP standards that any client can adopt.

**Samjhaiye:** "Agent Factory Stack" (bootcamp ki technologies ka set) mein Events **protocol layer** ka hissa hain. Yani yeh khula (open) MCP standard hai jo koi bhi client apna sakta hai — kisi ek company ki property nahi.

---

## 7. What you will learn (aap kya seekhenge)

> - Understand the Events extension and how clients subscribe

**Samjhaiye:** Events extension ko samjhenge, aur yeh ke client kaise subscribe karta hai (apni pasand ki khabrein chunta hai).

> - Emit events from the server when data changes in Neon, publishing them through a Queue (step 12) and keeping each user's subscriptions in their Durable Object (step 11)

**Samjhaiye:** Jab Neon database mein data badle to server se event bhejenge. Event **Queue** (step 12) ke zariye jaayega, aur har user ki subscriptions uske **Durable Object** (step 11) mein mehfooz rahengi. *Durable Object* ek chhota sa pakka store hai jo har user (ya company) ka apna hota hai.

> - Design event payloads that are useful to a model

**Samjhaiye:** Event ke andar ka data (payload) aisa banayenge jo AI model ke liye kaam ka ho — chhota, saaf aur kaam ki baat.

> - Combine events with tasks and widgets

**Samjhaiye:** Events ko **tasks** (step 14 ka lamba kaam) aur **widgets** (step 9 ka UI) ke saath jodenge. Maslan event aaye to model report ka task shuru kar de, ya ek widget dikha de.

---

## 8. What you will build (aap kya banayenge)

> Two events on the sales server: `order.created` (order ID, total and customer name, never full personal data) and `sales.threshold_reached` (month, total and threshold).

**Samjhaiye:** Sales server par do events banenge:
- `order.created` — is mein order ID, total raqam aur customer ka naam hoga. **Kabhi bhi poora personal data nahi** (jaise phone, address, CNIC).
- `sales.threshold_reached` — is mein mahina, total sale aur threshold (had) hogi.

> Clients subscribe per company;

**Samjhaiye:** Client har **company** ke hisaab se subscribe karta hai. Ek company ke events sirf usi company walon ko milenge.

> subscriptions and the last threshold sent live in each user's `UserState` Durable Object;

**Samjhaiye:** Subscriptions, aur aakhri baar kaunsi threshold wali khabar bheji gayi thi, yeh dono har user ke `UserState` Durable Object mein save hongi. (Is se hum ek hi threshold ki khabar do baar nahi bhejenge.)

> events go out through a Queue so a slow client never blocks `create_order`;

**Samjhaiye:** Events Queue ke zariye jaate hain, taake agar koi client dheema ho to `create_order` tool atak na jaye. Order foran ban jaye, khabar baad mein line se chali jaye.

> and every event has an ID so a client that receives it twice can ignore the copy.

**Samjhaiye:** Har event ka ek unique **ID** hota hai. Agar kisi client ko ek hi event do baar mil jaye (network mein aisa ho jaata hai), to woh ID dekh kar doosri copy ko nazar andaaz kar de. Isay **deduplication** kehte hain.

> A `list_recent_events` tool returns the same events for clients that don't support the extension yet.

**Samjhaiye:** `list_recent_events` naam ka ek tool wohi events list kar ke de dega, un clients ke liye jo abhi Events extension support nahi karte. Yeh hamara fallback hai.

---

## 9. Key concepts (ahem alfaaz)

> - **Events**: Server-initiated notifications about domain changes.

**Samjhaiye:** Server ki taraf se khud bheji gayi khabrein, business (domain) mein hone wali tabdeeliyon ke baare mein.

> - **Subscriptions**: How a client chooses what it wants to hear about.

**Samjhaiye:** Client kaise chunta hai ke usay kaunsi khabrein chahiye. Jaise YouTube channel subscribe karna.

> - **Delivery by poll, push or webhook**: The ways a client can receive events, and which ones each client supports.

**Samjhaiye:** Event pohanchane ke teen tareeqe (poll, push, webhook), aur kaunsa client kaunsa tareeqa support karta hai.

> - **Event ID and deduplication**: Every event carries a unique ID, so delivering it twice does no harm.

**Samjhaiye:** Har event ka apna unique ID hota hai, is liye agar woh do dafa pohanch bhi jaye to koi nuqsan nahi — doosri copy pehchan kar chhor di jaati hai.

> - **Event design**: Small, meaningful and actionable payloads that carry IDs, not full records or personal data.

**Samjhaiye:** Achha event chhota, ba-maani aur kaam ka hota hai. Us mein IDs hon, poore records ya logon ka personal data nahi. Agar model ko poori detail chahiye to woh ID se tool chala kar le le.

> - **Fallback**: A plain tool that returns recent events, for clients without the extension.

**Samjhaiye:** Ek seedha sa tool jo haal ke events wapas karta hai, un clients ke liye jin ke paas Events extension nahi.

---

## 10. Outline (step ka khaka)

> 1. What the Events extension provides

**Samjhaiye:** Pehle samjhenge ke Events extension kya kya deti hai.

> 2. Emitting events from a Worker

**Samjhaiye:** Phir Cloudflare Worker (hamara server) se events kaise bhejte hain.

> 3. Subscriptions and delivery

**Samjhaiye:** Phir subscriptions kaise kaam karti hain aur events kaise pohanchte hain.

> 4. Event-driven workflows with tasks and widgets

**Samjhaiye:** Aakhir mein events ki bunyaad par chalne wale workflows, jo tasks aur widgets ko istemal karte hain.

---

## 11. Prerequisites (pehle se kya chahiye)

> - [Step 14](../step-14-tasks/)

**Samjhaiye:** Step 14 (Tasks) mukammal hona chahiye, kyunke hum usi ka code copy kar ke aagay barhenge.

> - The tools and accounts listed in the main README

**Samjhaiye:** Main README mein jo tools aur accounts likhe hain (Cloudflare, Neon, GitHub Desktop, Claude waghaira) woh sab tayyar hon.

---

## 12. Build it with Claude Code (Claude ke saath banaiye)

> 🧭 **Work with the Panaversity AI Method.** Read Stockroom's ask and the submission checklist first, paste the prompts below as your brief, then improve, check and commit with the end-of-step prompt.

**Samjhaiye:** Panaversity AI Method ke mutabiq kaam karein:
1. Pehle Stockroom ki maang aur submission checklist parhein, taake pata ho ke aakhir mein kya chahiye.
2. Neeche diye prompts ko Claude ko apne "brief" (hidayat) ke taur par paste karein.
3. Aakhir mein "end-of-step prompt" se kaam ko behtar karein, check karein, aur commit karein.

> Every step is built with **Claude in a thread of your bootcamp's Claude project**, working on your local clone.

**Samjhaiye:** Har step Claude ke saath banta hai, aapke bootcamp wale Claude project ke ek **thread** mein. Claude aapke computer par maujood repo ki copy (local clone) par kaam karta hai.

> Follow the instructions in order and paste each prompt into the thread.

**Samjhaiye:** Hidayat tarteeb se follow karein aur har prompt thread mein paste karein. Order na torein.

> Read what Claude proposes before you approve it, because understanding the code is the point.

**Samjhaiye:** Claude jo plan ya code de, approve karne se pehle usay parhein. Asal maqsad code ko **samajhna** hai, sirf chalana nahi.

> Claude never commits or pushes: you review the changes, then commit and push them in GitHub Desktop.

**Samjhaiye:** Claude kabhi khud commit ya push nahi karta. Aap tabdeeliyan dekhte hain, phir GitHub Desktop mein khud commit aur push karte hain. Control insaan ke haath mein rehta hai (human in the loop).

> The prompts use Anthropic's `build-mcp-server` and `build-mcp-app` skills.

**Samjhaiye:** Yeh prompts Anthropic ki do skills use karte hain: `build-mcp-server` (server banane ke liye) aur `build-mcp-app` (widgets/UI ke liye). Yeh repo mein pehle se rakhi hain.

---

### Instruction 1: Naya thread aur step 14 ka code copy

> **1. Start a new thread for this step in your bootcamp's Claude project, then copy your step 14 code into `step-15-events/`.**

**Samjhaiye:** Apne Claude project mein is step ke liye naya thread kholein. Phir step 14 ka code `step-15-events/` folder mein copy karwayein.

**Prompt 1 (asal):**

```text
Copy my step-14 code into step-15-events/ and set it up as a new step by following "Copying a step" in AGENTS.md, so it deploys as learn-mcp-step-15 with its own resources and my earlier steps keep working while they are graded. Before you create anything, list what you will copy, rename and create, and tell me anything I have to do by hand.
```

**Prompt 1 — jumla ba jumla:**

- *"Copy my step-14 code into step-15-events/"* — Mera step 14 ka code `step-15-events/` folder mein copy karo.
- *"and set it up as a new step by following 'Copying a step' in AGENTS.md"* — Aur AGENTS.md file ke "Copying a step" wale hisse ke qawaid ke mutabiq isay naya step bana do. (Wahan likha hai: README copy na karo, step number har jagah badlo, naye resources banao, waghaira.)
- *"so it deploys as learn-mcp-step-15 with its own resources"* — Taake yeh `learn-mcp-step-15` naam se alag Worker ban kar deploy ho, aur iske apne resources hon: apna D1 auth database, apna Neon branch `step-15`, apni Hyperdrive config, apni queue aur workflow ke naam.
- *"and my earlier steps keep working while they are graded"* — Aur mere pichle steps (jin ki grading abhi chal rahi hai) kharab na hon. Agar resource share hua to naya step purane ko tor sakta hai.
- *"Before you create anything, list what you will copy, rename and create"* — Kuch banane se **pehle** mujhe list do ke kya copy karoge, kya naam badloge, aur kya naya banaoge. (Pehle plan, phir kaam.)
- *"and tell me anything I have to do by hand."* — Aur batao ke kaunse kaam mujhe khud haath se karne honge (jaise Cloudflare dashboard mein kuch karna ya secret dalna).

**Students ko point:** Is prompt mein sab se ahem cheez "pehle plan dikhao" hai. Aap plan parh kar hi approve karein.

---

### Instruction 2: Client support check aur plan

> **2. Check the Events extension's current client support, then plan.**

**Samjhaiye:** Pehle dekhein ke abhi kaunse clients Events support karte hain, phir plan banayein.

**Prompt 2 (asal):**

```text
Read the MCP Events extension docs linked in this step and explain how clients subscribe and how servers emit events (poll, push and webhook). Then plan event support for this server: the event names and payloads, where subscriptions live, how events are delivered through a queue, how duplicates are avoided, and a list_recent_events fallback tool for clients that don't support Events.
```

**Prompt 2 — jumla ba jumla:**

- *"Read the MCP Events extension docs linked in this step"* — Is step mein di gayi MCP Events ki docs parho (purani yaad par bharosa mat karo, kyunke extension Beta hai aur badalti rehti hai).
- *"and explain how clients subscribe and how servers emit events (poll, push and webhook)."* — Aur mujhe samjhao ke client kaise subscribe karta hai aur server teeno tareeqon (poll, push, webhook) se event kaise bhejta hai.
- *"Then plan event support for this server:"* — Phir hamare server mein events lagane ka plan banao, jis mein yeh cheezein hon:
  - *"the event names and payloads"* — events ke naam aur unke andar kya data jaayega.
  - *"where subscriptions live"* — subscriptions kahan save hongi.
  - *"how events are delivered through a queue"* — queue ke zariye events kaise pohanchenge.
  - *"how duplicates are avoided"* — ek hi event do baar pohanche to masla na ho, iska kya intezam hai.
  - *"and a list_recent_events fallback tool for clients that don't support Events."* — aur un clients ke liye `list_recent_events` fallback tool jo Events support nahi karte.

**Students ko point:** Yeh prompt code nahi likhwata, sirf **samajh aur plan** mangta hai. Pehle samjho, phir banao.

---

### Instruction 3: Events define karna

> **3. Define events.**

**Samjhaiye:** Ab dono events ki shakal (structure) tay karein.

**Prompt 3 (asal):**

```text
Define two events, order.created and sales.threshold_reached, with small, actionable payloads. Document each in the code.
```

**Prompt 3 — jumla ba jumla:**

- *"Define two events, order.created and sales.threshold_reached,"* — Do events define karo: `order.created` aur `sales.threshold_reached`.
- *"with small, actionable payloads."* — Unka payload chhota aur kaam ka ho — itna ke model us par koi action le sake (maslan order ID se order ki detail mangwa le). Bekaar ka bhaari data nahi.
- *"Document each in the code."* — Har event ko code mein comment ke zariye samjhao: yeh kab bhejta hai, is mein kya hai, aur kyun.

**Students ko point:** Bootcamp ke qawaid ke mutabiq har schema **Zod 4** se banta hai. Event payload mein personal data (phone, address) nahi jaana chahiye.

---

### Instruction 4: Events emit karna (bhejna)

> **4. Emit them.**

**Samjhaiye:** Ab events ko asal mein bhejne ka kaam karein. Yeh is step ka sab se lamba aur ahem prompt hai.

**Prompt 4 (asal):**

```text
Emit order.created whenever create_order succeeds, and sales.threshold_reached when monthly sales cross a configurable threshold. Write each event to an outbox table in the same transaction as the change that caused it (the transactional outbox pattern), then publish from the outbox through a queue like the one from step 12, so a slow client never blocks a tool call, a failed send after the commit never loses an event, and a rolled-back order never sends one. Decide where subscriptions and threshold state live, and explain the trade-off in NOTES.md: per user in their UserState Durable Object from step 11 (simple, but a company-wide event such as sales.threshold_reached must then find every subscribed user), or one Durable Object per company named from the company ID (one place to fan out, but it holds every member's subscriptions). Carry the step 7 tenant envelope on every event, and deliver it only to subscribers in the same company. If you deliver by webhook, check each URL yourself (https only, a host that isn't a private or local address, and no redirects followed) rather than relying on the platform to block internal addresses.
```

**Prompt 4 — jumla ba jumla:**

1. *"Emit order.created whenever create_order succeeds,"* — Jab bhi `create_order` tool kamyabi se order bana de, `order.created` event bhejo.

2. *"and sales.threshold_reached when monthly sales cross a configurable threshold."* — Aur jab mahine ki sale ek had paar kare to `sales.threshold_reached` bhejo. Yeh had **configurable** ho, yani har company apni had khud set kar sake (hard-coded nahi).

3. *"Write each event to an outbox table in the same transaction as the change that caused it (the transactional outbox pattern),"* — Har event ko pehle database ki ek **outbox table** mein likho, aur **usi transaction** mein jis mein order save ho raha hai. Isay "transactional outbox pattern" kehte hain.
   - *Misaal:* Dak khane ka "outbox" tray socho. Order bhi save hoga aur uski chitthi bhi tray mein rakhi jaayegi — dono ek saath, ya dono nahi.

4. *"then publish from the outbox through a queue like the one from step 12,"* — Phir outbox se events uthao aur step 12 jaisi queue ke zariye bhejo.

5. *"so a slow client never blocks a tool call,"* — Taake agar koi client dheema ho to tool call atke nahi.

6. *"a failed send after the commit never loses an event,"* — Agar order save hone ke baad bhejna fail ho jaye, to bhi event gum na ho — kyunke woh outbox mein mehfooz hai aur dobara bheja ja sakta hai.

7. *"and a rolled-back order never sends one."* — Aur agar order **roll back** ho jaye (yani kisi ghalti ki wajah se cancel ho kar save hi na ho), to uska event bhi na jaye. Kyunke event aur order ek hi transaction mein the, dono saath hi cancel ho jaate hain.

   **Students ko point:** Point 5, 6 aur 7 hi outbox pattern ki teen wajahein hain. Inhein yaad karwayein.

8. *"Decide where subscriptions and threshold state live, and explain the trade-off in NOTES.md:"* — Faisla karo ke subscriptions aur threshold ki halat (aakhri baar kab bheja) kahan rakhni hai, aur NOTES.md mein iska **trade-off** (faida aur nuqsan) likho. Do options hain:

9. *"per user in their UserState Durable Object from step 11 (simple, but a company-wide event such as sales.threshold_reached must then find every subscribed user),"* — **Option A:** Har user ke apne `UserState` Durable Object mein (step 11 wala). Faida: aasaan hai. Nuqsan: `sales.threshold_reached` poori company ka event hai, to har subscribed user ko alag alag dhoondna parega.

10. *"or one Durable Object per company named from the company ID (one place to fan out, but it holds every member's subscriptions)."* — **Option B:** Har company ka ek Durable Object, jiska naam company ID se bane. Faida: ek hi jagah se sab ko event bhej sakte hain (*fan out* = ek se bohat logon tak phailana). Nuqsan: us ek object mein company ke har member ki subscriptions jama ho jaati hain.

    **Students ko point:** Yahan koi ek "sahi jawab" nahi. Student ko khud faisla kar ke apni wajah NOTES.md mein likhni hai. Defence video mein bhi yahi poocha ja sakta hai.

11. *"Carry the step 7 tenant envelope on every event,"* — Har event ke saath step 7 wala **tenant envelope** bhejo. Yani har event par likha ho: kaunsi company (`orgId`), kaunsa user (`userId`), aur kaunsi request (`requestId`). *Tenant* = hamara customer company.

12. *"and deliver it only to subscribers in the same company."* — Aur event sirf usi company ke subscribers ko do. Ek company ka order kabhi doosri company ko nazar na aaye. Yeh bootcamp ka sab se sakht qanoon hai: cross-tenant leak ho to step fail.

13. *"If you deliver by webhook, check each URL yourself"* — Agar webhook se bhej rahe ho, to har URL khud check karo:
    - *"(https only,"* — sirf `https` (mehfooz) address, `http` nahi.
    - *"a host that isn't a private or local address,"* — address kisi private ya local network ka na ho (jaise `localhost`, `127.0.0.1`, `10.x.x.x`). Warna koi bura aadmi hamare server se andar ke systems par request bhijwa sakta hai — isay **SSRF** attack kehte hain.
    - *"and no redirects followed)"* — redirect follow na karo, kyunke ek theek URL aapko redirect kar ke kisi andar wale address par bhej sakta hai.
    - *"rather than relying on the platform to block internal addresses."* — Yeh na socho ke Cloudflare khud rok dega. Apni hifazat khud karo.

---

### Instruction 5: Tasks aur widgets se jorna

> **5. Connect to tasks and widgets.**

**Samjhaiye:** Events ko step 14 ke tasks aur step 9 ke widgets ke saath jorein.

**Prompt 5 (asal):**

```text
Show how an event can lead the model to start a report task or show a widget, and add an example flow.
```

**Prompt 5 — jumla ba jumla:**

- *"Show how an event can lead the model to start a report task"* — Dikhao ke ek event aane par model kaise report banane ka task shuru kar sakta hai. Maslan `sales.threshold_reached` aaye to model mahine ki sales report ka task chala de.
- *"or show a widget,"* — Ya koi widget dikha de, jaise naye order ka chhota card.
- *"and add an example flow."* — Aur ek misaal ka flow likho: event aaya → model ne kya socha → kaunsa tool/task chala → user ko kya dikha.

**Students ko point:** Yahi "Generative UI + MCP" ka asal khwab hai: business mein kuch hua, aur AI ne khud munasib kaam ya screen chun li.

---

### Instruction 6: Test karna

> **6. Test it.**

**Samjhaiye:** Ab sab kuch test karein aur deploy karein.

**Prompt 6 (asal):**

```text
Add list_recent_events as the fallback, and tests that one company never receives another company's events and that a duplicate delivery is ignored. Then deploy and give me a way to trigger each event and confirm it arrived.
```

**Prompt 6 — jumla ba jumla:**

- *"Add list_recent_events as the fallback,"* — `list_recent_events` tool fallback ke taur par banao (un clients ke liye jo Events nahi samajhte, jaise abhi Claude).
- *"and tests that one company never receives another company's events"* — Aur aisa test likho jo saabit kare ke ek company ko kabhi doosri company ka event nahi milta (tenant isolation test).
- *"and that a duplicate delivery is ignored."* — Aur yeh test ke agar ek hi event do baar pohanche to doosri baar usay chhor diya jaata hai (deduplication test).
- *"Then deploy"* — Phir server ko Cloudflare par deploy karo.
- *"and give me a way to trigger each event and confirm it arrived."* — Aur mujhe tareeqa batao ke main har event khud kaise chalaun (maslan order bana kar) aur kaise confirm karun ke woh pohanch gaya.

---

## 13. Testing targets (kahan test karna hai)

> - claude.ai and Claude Desktop (primary)

**Samjhaiye:** Asal testing claude.ai aur Claude Desktop par. (Yaad rahe, Claude abhi Events support nahi karta, to wahan `list_recent_events` se test hoga.)

> - ChatGPT (custom MCP server)

**Samjhaiye:** ChatGPT mein custom MCP server ke taur par jor kar bhi test karna hai (wahan sirf webhook wala tareeqa support hai).

---

## 14. Submission checklist (jama karwane se pehle)

> Submit through your **fork**, following SUBMITTING.md. ⛔ Do not open a pull request to the bootcamp repo.

**Samjhaiye:** Apna kaam apne **fork** (repo ki apni copy) ke zariye jama karwayein, SUBMITTING.md ke mutabiq. Bootcamp ki asal repo par **pull request bilkul na kholein**.

> - [ ] Your fork is synced with the bootcamp repo

**Samjhaiye:** Aapka fork bootcamp ki asal repo ke saath sync (barabar, updated) ho.

> - [ ] All code for this step is in `step-15-events/` and pushed to your fork

**Samjhaiye:** Is step ka saara code `step-15-events/` folder mein ho aur aapke fork par push ho chuka ho.

> - [ ] No secrets are committed (`.dev.vars.example` only)

**Samjhaiye:** Koi secret (password, API key, connection string) commit na ho. Sirf `.dev.vars.example` (jaali/placeholder values wali file) commit ho.

> - [ ] The server is deployed to your own Cloudflare account and the `/mcp` URL works

**Samjhaiye:** Server aapke apne Cloudflare account par deploy ho aur `/mcp` wala URL chal raha ho.

> - [ ] Tenant isolation: events and subscriptions never cross companies, and the test for it passes

**Samjhaiye:** Events aur subscriptions kabhi ek company se doosri company mein na jayein, aur iska test pass ho raha ho.

> - [ ] It works in claude.ai or Claude Desktop. If Claude doesn't support this extension yet, the rest of the server still works there and your NOTES.md records the support status from the client support matrix

**Samjhaiye:** Claude mein kaam kare. Agar Claude abhi yeh extension support nahi karta, to baqi server wahan theek chale, aur NOTES.md mein likha ho ke support matrix ke mutabiq support ki kya halat hai.

> - [ ] It works in ChatGPT (custom MCP server), with the same exception and NOTES.md entry if ChatGPT doesn't support this extension yet

**Samjhaiye:** ChatGPT mein bhi kaam kare, aur agar wahan support na ho to wohi chhoot aur NOTES.md mein entry.

> - [ ] Project defence recorded (up to five minutes: it works, one tool end to end, one tenant-isolation decision, one change you made) and its link added to this step's NOTES.md

**Samjhaiye:** Step 15 ek **milestone** hai, is liye **project defence** video record karni hai (zyada se zyada 5 minute). Is mein dikhana hai: (1) cheez chal rahi hai, (2) ek tool shuru se aakhir tak samjhana, (3) tenant isolation ka ek faisla, (4) ek tabdeeli jo aapne khud ki. Video ka link NOTES.md mein dalna hai. Yeh pass/fail gate hai.

> - [ ] Screenshots are committed in this step's folder as `claude.png` and `chatgpt.png` (add more files if you need them, and crop out anything private), showing an event being received (or a note on client support if it isn't available yet) in **Claude** and **ChatGPT**

**Samjhaiye:** Is step ke folder mein `claude.png` aur `chatgpt.png` screenshots commit hon. Zaroorat ho to aur bhi add kar sakte hain. Private cheezein crop kar dein. Screenshot mein event aata hua dikhe, ya agar support nahi to support ka note.

> - [ ] NOTES.md starts with this step's live `/mcp` URL

**Samjhaiye:** NOTES.md ki pehli line is step ka live `/mcp` URL ho.

> - [ ] **Reflection:** `NOTES.md` ends with three lines in your own words: what you learned, what was hard and how you got past it, and what you will learn next on your own

**Samjhaiye:** NOTES.md ke aakhir mein apne alfaaz mein teen lines:
1. Maine kya seekha.
2. Kya mushkil tha aur main ne usay kaise hal kiya.
3. Ab main khud se aagay kya seekhunga.

Yeh "apni taleem ki zimmedari khud lena" (self-directed learner) wala hissa hai.

> - [ ] Tagged `step-15-done` and pushed (in GitHub Desktop: **History**, right-click the commit, **Create Tag…**, then **Push origin**)

**Samjhaiye:** Aakhri commit par `step-15-done` tag lagayein aur push karein. GitHub Desktop mein: **History** kholein → commit par right-click → **Create Tag…** → naam `step-15-done` → phir **Push origin**.

> - [ ] Submitted once through the form, or your response there updated: fork URL, the last step you completed and its live server URL

**Samjhaiye:** Form ek hi dafa bharein (ya pehle se bhara ho to update karein): fork ka URL, aakhri mukammal step, aur us step ka live server URL.

---

## 15. References aur footer

> - MCP: Events

**Samjhaiye:** Mazeed parhne ke liye MCP Events ki official documentation.

> ← Step 14: Long-Running Work with Tasks · Roadmap · Step 16: Security Hardening for MCP Servers →

**Samjhaiye:** Neeche navigation hai: pichla step (14: Tasks), poora roadmap, aur agla step (16: Security Hardening).

---

## 16. Class ke liye khulasa (5 points jo students ko yaad rehne chahiye)

1. **Event = server ki taraf se khud aane wali khabar.** Polling (baar baar poochna) ka hal.
2. **Teen delivery tareeqe:** poll, push, webhook. Claude abhi support nahi karta, ChatGPT sirf webhook. Is liye `list_recent_events` fallback zaroori.
3. **Transactional outbox:** event aur order ek hi transaction mein save — na event gum, na ghalat event.
4. **Event ID se deduplication:** do baar aaye to doosri copy ignore.
5. **Tenant isolation:** har event par company ka envelope, aur sirf usi company ko delivery. Webhook URL ki khud jaanch (https, private address nahi, redirect nahi).
