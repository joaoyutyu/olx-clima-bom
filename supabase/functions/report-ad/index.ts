import { createClient } from "npm:@supabase/supabase-js@2";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, accept, content-type",
};
const AD_ID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const REPORT_REASONS = new Set([
  "Golpe/Fraude",
  "Produto já vendido",
  "Categoria errada",
  "Outro",
]);

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

function getDefaultKey(environmentVariable: string) {
  const value = Deno.env.get(environmentVariable);
  if (value) return value;
  const keySet = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (!keySet) return "";
  try {
    const parsed = JSON.parse(keySet);
    return typeof parsed.default === "string" ? parsed.default : "";
  } catch {
    return "";
  }
}

function getPublishableKey() {
  const value = Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
  if (value) return value;
  const keySet = Deno.env.get("SUPABASE_PUBLISHABLE_KEYS");
  if (!keySet) return "";
  try {
    const parsed = JSON.parse(keySet);
    return typeof parsed.default === "string" ? parsed.default : "";
  } catch {
    return "";
  }
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (request.method !== "POST") return jsonResponse({ error: "Use POST para enviar uma denúncia." }, 405);

  try {
    const authorization = request.headers.get("Authorization");
    if (!authorization?.startsWith("Bearer ")) {
      return jsonResponse({ error: "Entre na sua conta para denunciar um anúncio." }, 401);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")?.replace(/\/+$/, "");
    const publishableKey = getPublishableKey();
    const serviceRoleKey = getDefaultKey("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !publishableKey || !serviceRoleKey) {
      return jsonResponse({ error: "O serviço de denúncias não está configurado." }, 503);
    }

    const userClient = createClient(supabaseUrl, publishableKey, {
      global: { headers: { Authorization: authorization } },
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });
    const { data: userData, error: authError } = await userClient.auth.getUser();
    if (authError || !userData.user) {
      return jsonResponse({ error: "Sua sessão expirou. Entre novamente." }, 401);
    }

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "A denúncia está em formato inválido." }, 400);
    }
    if (typeof body.adId !== "string" || !AD_ID_PATTERN.test(body.adId)) {
      return jsonResponse({ error: "O anúncio selecionado não é válido." }, 400);
    }
    if (typeof body.reason !== "string" || !REPORT_REASONS.has(body.reason)) {
      return jsonResponse({ error: "Selecione um motivo válido para a denúncia." }, 400);
    }

    const adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });
    const { data: ad, error: adError } = await adminClient
      .from("ads")
      .select("id,user_id,title,moderation_status")
      .eq("id", body.adId)
      .eq("moderation_status", "approved")
      .maybeSingle();
    if (adError) {
      console.error("Falha ao carregar anúncio para denúncia:", adError);
      return jsonResponse({ error: "Não foi possível verificar o anúncio selecionado." }, 500);
    }
    if (!ad) return jsonResponse({ error: "Este anúncio não está mais disponível para denúncia." }, 404);
    if (ad.user_id === userData.user.id) {
      return jsonResponse({ error: "Você não pode denunciar seu próprio anúncio." }, 400);
    }

    const { data: report, error: reportError } = await adminClient
      .from("ad_reports")
      .insert({
        ad_id: ad.id,
        ad_title: ad.title,
        reporter_id: userData.user.id,
        reported_user_id: ad.user_id,
        reason: body.reason,
      })
      .select("id")
      .single();
    if (reportError) {
      if (reportError.code === "23505") {
        return jsonResponse({ error: "Você já enviou uma denúncia aberta para este anúncio." }, 409);
      }
      console.error("Falha ao salvar denúncia:", reportError);
      return jsonResponse({ error: "Não foi possível enviar a denúncia. Tente novamente." }, 500);
    }

    return jsonResponse({ submitted: true, reportId: report.id }, 201);
  } catch (error) {
    console.error("Falha na função de denúncias:", error);
    return jsonResponse({ error: "Não foi possível concluir a denúncia." }, 500);
  }
});
