import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { init, handler } from "./app.ts";

init(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "");
Deno.serve(handler);
