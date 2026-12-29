import { NextResponse, type NextRequest } from "next/server";
import { ownerContext, pendingInbox, privateHeaders, startInbox, withHandoff } from "@/lib/connections/customer-channel-auth";
import { channelInput } from "@/lib/connections/customer-channel-contract";
import { listMetaPages } from "@/lib/connections/customer-channel-read";
import { bindMeta, changeCustomerChannel, channelDirectory } from "@/lib/connections/customer-channel-service";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
const reply = (data: object, status=200) => NextResponse.json(data,{status,headers:privateHeaders});
const fail = (status:number) => reply({error:"Customer source unavailable"},status);

export async function POST(request: NextRequest) {
  try {
    if (request.headers.get("content-type")?.split(";")[0]!=="application/json") return fail(415);
    if (Number(request.headers.get("content-length"))>4096) return fail(413);
    const ctx = await ownerContext(request);
    if (!ctx) return fail(403);
    const body = await request.text();
    if (Buffer.byteLength(body)>4096) return fail(413);
    let input;
    try { input=channelInput.parse(JSON.parse(body)); } catch { return fail(422); }
    if (input.op==="authorize") return startInbox(ctx,input.kind,input.onboarding);
    if (input.op==="read" || input.op==="bind") {
      const pending = pendingInbox(request,ctx);
      if (input.op==="bind") {
        if (!pending?.token || pending.kind!==input.kind) return fail(403);
        const pages = await listMetaPages(pending.kind,pending.token);
        const selected = pages.filter(({binding})=>binding.page===input.page && binding.owner===input.owner);
        if (selected.length!==1) return fail(403);
        await bindMeta(ctx,selected[0].binding);
        return withHandoff(reply({ok:true}));
      }
      const directory = await channelDirectory(ctx);
      // The chooser needs names and identifiers, never saved message history.
      directory.contacts.forEach(contact=>{ contact.timeline=[]; });
      const pages = pending?.token ? await listMetaPages(pending.kind,pending.token).catch(()=>[]) : [];
      return reply({directory,pages:pages.map(({label,binding:{kind,page,owner}})=>({label,kind,page,owner})), choosing:!!pending?.token});
    }
    const receipt = await changeCustomerChannel(ctx,input);
    return reply({ok:receipt.ok===true,replayed:receipt.replayed===true});
  } catch(error) {
    const code = (error as {code?:string})?.code;
    return fail(code==="42501"?403:code==="PT409" || code==="23505"?409:503);
  }
}
