import { createClient } from "npm:@supabase/supabase-js@2";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, accept, content-type",
};
const AD_ID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const AD_PHOTO_BUCKET = "ad-photos";
const PENDING_PHOTO_BUCKET = "moderation-pending-photos";
const MAX_AD_PHOTOS = 3;
const MAX_AD_PHOTO_SIZE = 5 * 1024 * 1024;
const AD_PHOTO_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

function getDefaultKey(name: string) {
  const value = Deno.env.get(name);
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
  if (request.method !== "POST") return jsonResponse({ error: "Use POST para aprovar um anúncio." }, 405);

  let uploadedPaths: string[] = [];
  let adminClient: ReturnType<typeof createClient> | null = null;
  try {
    const authorization = request.headers.get("Authorization");
    if (!authorization?.startsWith("Bearer ")) {
      return jsonResponse({ error: "Entre na sua conta para acessar o painel administrativo." }, 401);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")?.replace(/\/+$/, "");
    const publishableKey = getPublishableKey();
    const serviceRoleKey = getDefaultKey("SUPABASE_SERVICE_ROLE_KEY");
    const adminEmail = Deno.env.get("ADMIN_EMAIL")?.trim().toLowerCase();
    if (!supabaseUrl || !publishableKey || !serviceRoleKey || !adminEmail) {
      return jsonResponse({ error: "O painel administrativo ainda não foi configurado no servidor." }, 503);
    }

    const userClient = createClient(supabaseUrl, publishableKey, {
      global: { headers: { Authorization: authorization } },
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });
    const { data: userData, error: authError } = await userClient.auth.getUser();
    if (authError || !userData.user) {
      return jsonResponse({ error: "Sua sessão expirou. Entre novamente." }, 401);
    }
    if (
      userData.user.email?.trim().toLowerCase() !== adminEmail ||
      !userData.user.email_confirmed_at
    ) {
      return jsonResponse({ error: "Esta conta não tem permissão para acessar o painel." }, 403);
    }

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "A solicitação está inválida." }, 400);
    }
    if (typeof body.adId !== "string" || !AD_ID_PATTERN.test(body.adId)) {
      return jsonResponse({ error: "O anúncio selecionado não é válido." }, 400);
    }

    adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });
    const { data: ad, error: adError } = await adminClient
      .from("ads")
      .select("id,user_id,image_url,image_urls,moderation_job_id,moderation_status")
      .eq("id", body.adId)
      .maybeSingle();
    if (adError) {
      console.error("Falha ao carregar anúncio para aprovação:", adError);
      return jsonResponse({ error: "Não foi possível carregar o anúncio selecionado." }, 500);
    }
    if (!ad || !ad.user_id) return jsonResponse({ error: "O anúncio não existe mais." }, 404);
    if (
      ad.moderation_status !== "pending" &&
      ad.moderation_status !== "blocked" &&
      ad.moderation_status !== "approved"
    ) {
      return jsonResponse({ error: "Este anúncio não pode ser aprovado neste status." }, 409);
    }

    const { data: retryJob, error: retryJobError } = await adminClient
      .from("moderation_retry_queue")
      .select("job_id,pending_photo_paths")
      .eq("ad_id", ad.id)
      .maybeSingle();
    if (retryJobError) {
      console.error("Falha ao carregar fotos aguardando aprovação:", retryJobError);
      return jsonResponse({ error: "Não foi possível carregar as fotos aguardando moderação." }, 500);
    }
    if (
      retryJob &&
      ad.moderation_status === "pending" &&
      retryJob.job_id !== ad.moderation_job_id
    ) {
      return jsonResponse({ error: "A fila de fotos mudou. Atualize o painel e tente novamente." }, 409);
    }

    const imageUrls = [...new Set([
      ...(Array.isArray(ad.image_urls) ? ad.image_urls.filter((url): url is string => typeof url === "string") : []),
      ...(ad.image_url ? [ad.image_url] : []),
    ])];
    const imagePrefix = `${supabaseUrl}/storage/v1/object/public/${AD_PHOTO_BUCKET}/`;
    if (imageUrls.some((url) => {
      if (!url.startsWith(imagePrefix)) return true;
      try {
        const path = decodeURIComponent(url.slice(imagePrefix.length).split(/[?#]/, 1)[0]);
        return !path.startsWith(`${ad.user_id}/`) || path.split("/").includes("..");
      } catch {
        return true;
      }
    })) {
      return jsonResponse({ error: "Não foi possível validar as fotos já vinculadas ao anúncio." }, 409);
    }

    const pendingPhotoPaths = [...new Set(retryJob?.pending_photo_paths || [])];
    if (pendingPhotoPaths.some((path: unknown) =>
      typeof path !== "string" ||
      !path.startsWith(`${ad.user_id}/`) ||
      path.split("/").includes("..")
    )) {
      return jsonResponse({ error: "Não foi possível validar as fotos aguardando moderação." }, 409);
    }
    if (!pendingPhotoPaths.length && ad.moderation_status === "approved") {
      return jsonResponse({ error: "Este anúncio não tem fotos pendentes para publicar." }, 404);
    }
    if (imageUrls.length + pendingPhotoPaths.length > MAX_AD_PHOTOS) {
      return jsonResponse({ error: "O anúncio possui mais fotos do que o limite permitido." }, 409);
    }

    for (const pendingPath of pendingPhotoPaths) {
      const { data: file, error: downloadError } = await adminClient.storage
        .from(PENDING_PHOTO_BUCKET)
        .download(pendingPath);
      if (downloadError || !file) {
        throw new Error("Não foi possível carregar uma foto aguardando moderação.");
      }
      const mimeType = file.type.split(";")[0].trim().toLowerCase();
      if (!AD_PHOTO_MIME_TYPES.has(mimeType) || file.size === 0 || file.size > MAX_AD_PHOTO_SIZE) {
        throw new Error("Uma foto aguardando moderação está inválida.");
      }
      const extension = mimeType === "image/jpeg" ? "jpg" : mimeType.slice("image/".length);
      const objectPath = `${ad.user_id}/${crypto.randomUUID()}.${extension}`;
      const { error: uploadError } = await adminClient.storage
        .from(AD_PHOTO_BUCKET)
        .upload(objectPath, file, {
          contentType: mimeType,
          cacheControl: "31536000",
          upsert: false,
        });
      if (uploadError) throw new Error(`Não foi possível publicar uma foto do anúncio: ${uploadError.message}`);
      uploadedPaths.push(objectPath);
      const { data: publicUrl } = adminClient.storage.from(AD_PHOTO_BUCKET).getPublicUrl(objectPath);
      imageUrls.push(publicUrl.publicUrl);
    }

    const { data: updatedAd, error: updateError } = await adminClient
      .from("ads")
      .update({
        image_url: imageUrls[0] || null,
        image_urls: imageUrls,
        moderation_status: "approved",
        moderation_reason: null,
        moderated_at: new Date().toISOString(),
        moderation_job_id: null,
      })
      .eq("id", ad.id)
      .select("id")
      .maybeSingle();
    if (updateError || !updatedAd) {
      throw new Error(updateError?.message || "O anúncio não existe mais.");
    }

    let cleanupWarning = false;
    const { error: logError } = await adminClient.from("moderation_logs").insert({
      user_id: ad.user_id,
      ad_id: ad.id,
      decision: "approved",
      reason: "Aprovado manualmente pela administração.",
    });
    if (logError) {
      console.error("Anúncio aprovado, mas o histórico não foi salvo:", logError);
      cleanupWarning = true;
    }

    if (retryJob) {
      const { error: queueError } = await adminClient
        .from("moderation_retry_queue")
        .delete()
        .eq("ad_id", ad.id)
        .eq("job_id", retryJob.job_id);
      if (queueError) {
        console.error("Anúncio aprovado, mas a fila de fotos não foi removida:", queueError);
        cleanupWarning = true;
      } else {
        const { error: photoError } = await adminClient.storage
          .from(PENDING_PHOTO_BUCKET)
          .remove(pendingPhotoPaths);
        if (photoError) {
          console.error("Anúncio aprovado, mas as fotos temporárias não foram removidas:", photoError);
          cleanupWarning = true;
        }
      }
    }
    return jsonResponse({
      updated: true,
      status: "approved",
      photosPublished: uploadedPaths.length,
      cleanupWarning,
    });
  } catch (error) {
    console.error("Falha ao aprovar anúncio e publicar fotos:", error);
    if (adminClient && uploadedPaths.length) {
      const { error: cleanupError } = await adminClient.storage.from(AD_PHOTO_BUCKET).remove(uploadedPaths);
      if (cleanupError) console.error("Falha ao limpar fotos publicadas parcialmente:", cleanupError);
    }
    return jsonResponse({
      error: error instanceof Error ? error.message : "Não foi possível aprovar o anúncio.",
    }, 500);
  }
});
