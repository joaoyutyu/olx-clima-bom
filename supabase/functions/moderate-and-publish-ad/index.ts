import { createClient } from "npm:@supabase/supabase-js@2";

const PHOTO_BUCKET = "ad-photos";
const PENDING_PHOTO_BUCKET = "moderation-pending-photos";
const MAX_PHOTOS = 3;
const MAX_PHOTO_SIZE = 5 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, accept, content-type, x-moderation-retry-secret",
};

class HttpError extends Error {
  status: number;
  code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type Photo = {
  bytes: Uint8Array;
  mimeType: string;
  base64: string;
};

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
  const value = Deno.env.get("SUPABASE_ANON_KEY") ||
    Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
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

function normalizeForModeration(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[@]/g, "a")
    .replace(/[0]/g, "o")
    .replace(/[1!|]/g, "i")
    .replace(/[3]/g, "e")
    .replace(/[4]/g, "a")
    .replace(/[5$]/g, "s")
    .replace(/[7]/g, "t")
    .replace(/[^a-z0-9:/._?=&%-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function detectTextViolation(title: string, description: string) {
  const rawText = `${title}\n${description}`;
  const text = normalizeForModeration(rawText);
  const rules: Array<{ pattern: RegExp; reason: string }> = [
    {
      pattern: /\b(?:nsfw|porn|porno|pornografia|pornografico|nudez|nudes|nudity|nua|nuas|nuos|conteudo adulto|conteudo sexual|sexo explicito|material erotico|prostituicao|garota de programa)\b/,
      reason: "Conteúdo adulto, sexual ou nudez não é permitido.",
    },
    {
      pattern: /\b(?:violencia|gore|decapitacao|assassinato|assassinar|matar|tortura|execucao|corpo mutilado|sangue explicito)\b/,
      reason: "Conteúdo violento ou gráfico não é permitido.",
    },
    {
      pattern: /\b(?:armas?|armamento|pistola|revolver|fuzil|rifle|espingarda|municao|municoes|granada|explosivo|bomba|taser|soco ingles|arma branca|faca tatica|faca de combate|canivete|espada)\b/,
      reason: "Armas e itens usados para violência não são permitidos.",
    },
    {
      pattern: /\b(?:maconha|cocaina|crack|heroina|metanfetamina|ecstasy|mdma|lsd|haxixe|entorpecente|entorpecentes|trafico de drogas|venda de drogas|drogas ilicitas)\b/,
      reason: "Drogas e atividades ilícitas não são permitidas.",
    },
    {
      pattern: /\b(?:golpe|golpes|fraude|fraudes|estelionato|phishing|piramide financeira|comprovante falso|documento falso|identidade falsa)\b/,
      reason: "Golpes, fraudes e documentos falsos não são permitidos.",
    },
    {
      pattern: /\b(?:pix|taxa|deposito|transferencia|pagamento|sinal)\b.{0,60}\b(?:antecipado|antecipada|para liberar|para desbloquear|para confirmar|garantido|garantida)\b|\b(?:renda|lucro|ganho|retorno|investimento)\b.{0,45}\b(?:garantido|garantida|sem risco|imediato|imediata)\b|\b(?:dinheiro facil|emprestimo facil|credito facil)\b/,
      reason: "Ofertas com sinais de golpe ou promessa financeira enganosa não são permitidas.",
    },
    {
      pattern: /\b(?:spam|mensagem em massa|grupo vip|clique no link|acesse o link|renda extra|ganhe dinheiro facil|premio gratis|sorteio falso|link na bio|chama no direct|invista agora)\b/,
      reason: "Spam e ofertas promocionais suspeitas não são permitidos.",
    },
  ];

  for (const rule of rules) {
    if (rule.pattern.test(text)) return rule.reason;
  }

  if (
    /\bhxxps?\s*:/i.test(rawText) ||
    /\bwww\s*(?:\[dot\]|\(dot\)|\s+dot\s+)\b/i.test(rawText) ||
    /\b[a-z0-9-]+\s*(?:\[dot\]|\(dot\)|\s+dot\s+)\s*(?:com|net|org|br|ly|co)\b/i.test(rawText)
  ) {
    return "Links disfarçados ou inseguros não são permitidos.";
  }

  const urls = rawText.match(/(?:https?:\/\/|www\.)[^\s<>"']+/gi) || [];
  const knownDomains = rawText.match(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com\.br|com|net|org|gov\.br|edu\.br|br|info|site|online|shop|xyz|top|click|icu|work|cam|gq|tk|ml|cf|ga|link|ly|co|gl|gd|at|io|app|dev|cc|biz)(?:\/[^\s<>"']*)?/gi) || [];
  for (const rawUrl of new Set([...urls, ...knownDomains])) {
    const cleanedUrl = rawUrl.replace(/[),.;!?]+$/g, "");
    try {
      const parsed = new URL(cleanedUrl.startsWith("www.") ? `https://${cleanedUrl}` : cleanedUrl);
      const hostname = parsed.hostname.toLowerCase();
      const shorteners = new Set([
        "bit.ly",
        "tinyurl.com",
        "t.co",
        "goo.gl",
        "is.gd",
        "cutt.ly",
        "rb.gy",
        "rebrand.ly",
        "ow.ly",
        "shorturl.at",
      ]);
      const suspiciousTlds = new Set(["xyz", "top", "click", "icu", "work", "cam", "gq", "tk", "ml", "cf", "ga"]);
      const tld = hostname.split(".").pop() || "";
      const hasIpAddress = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
      const hasRedirectParameter = [...parsed.searchParams.keys()].some(key =>
        /^(?:url|redirect|redirect_uri|continue|next|target|destination|return)$/i.test(key)
      );

      if (
        parsed.protocol !== "https:" ||
        parsed.username ||
        parsed.password ||
        hostname.includes("xn--") ||
        hasIpAddress ||
        [...shorteners].some(domain => hostname === domain || hostname.endsWith(`.${domain}`)) ||
        suspiciousTlds.has(tld) ||
        hasRedirectParameter
      ) {
        return "O anúncio contém um link suspeito ou inseguro.";
      }
    } catch {
      return "O anúncio contém um link inválido ou suspeito.";
    }
  }

  return null;
}

function matchesImageSignature(bytes: Uint8Array, mimeType: string) {
  if (mimeType === "image/jpeg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mimeType === "image/png") {
    return bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  }
  if (mimeType === "image/webp") {
    return bytes.length >= 12 &&
      String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
      String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
  }
  if (mimeType === "image/gif") {
    const signature = String.fromCharCode(...bytes.slice(0, 6));
    return signature === "GIF87a" || signature === "GIF89a";
  }
  return false;
}

function bytesToBase64(bytes: Uint8Array) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function moderationReason(result: Record<string, unknown>) {
  const categories = result.categories as Record<string, boolean> | undefined;
  if (!categories) return "Conteúdo impróprio ou não permitido.";
  if (categories.sexual || categories["sexual/minors"]) {
    return "Conteúdo adulto, sexual ou nudez não é permitido.";
  }
  if (
    categories.hate ||
    categories["hate/threatening"] ||
    categories.harassment ||
    categories["harassment/threatening"]
  ) {
    return "Conteúdo de ódio, discriminação ou assédio não é permitido.";
  }
  if (categories.violence || categories["violence/graphic"]) {
    return "Conteúdo violento ou gráfico não é permitido.";
  }
  if (categories.illicit || categories["illicit/violent"]) {
    return "Drogas e atividades ilícitas não são permitidas.";
  }
  return "Conteúdo impróprio ou não permitido.";
}

async function runOpenAiModeration(input: Array<Record<string, unknown>>, apiKey: string) {
  let response: Response;
  try {
    response = await fetchWithTimeout("https://api.openai.com/v1/moderations", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "omni-moderation-latest", input }),
    });
  } catch (error) {
    console.error("Falha ao conectar ao serviço de moderação:", error);
    throw new HttpError(503, "A verificação automática está indisponível. O anúncio não foi publicado.");
  }

  if (!response.ok) {
    let providerError: Record<string, string> = {};
    try {
      const payload = await response.json();
      if (payload && typeof payload === "object" && payload.error && typeof payload.error === "object") {
        const error = payload.error as Record<string, unknown>;
        for (const field of ["type", "code", "param", "message"] as const) {
          const value = error[field];
          if (typeof value === "string" && value.trim()) {
            providerError[field] = field === "message" ? value.slice(0, 500) : value;
          }
        }
      }
    } catch (error) {
      console.error("Não foi possível ler os detalhes do erro de moderação:", error);
    }
    console.error("Serviço de moderação retornou erro:", JSON.stringify({
      status: response.status,
      requestId: response.headers.get("x-request-id"),
      ...providerError,
    }));
    throw new HttpError(503, "A verificação automática está indisponível. O anúncio não foi publicado.");
  }

  let payload: Record<string, unknown>;
  try {
    payload = await response.json();
  } catch {
    throw new HttpError(503, "A verificação automática retornou uma resposta inválida.");
  }

  const results = payload.results;
  if (!Array.isArray(results) || results.length === 0) {
    throw new HttpError(503, "A verificação automática não retornou um resultado válido.");
  }
  const flagged = results.find((item: Record<string, unknown>) => item.flagged === true);
  return flagged ? moderationReason(flagged) : null;
}

async function runVisualHook(photo: Photo, apiUrl: string, apiKey: string) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  let response: Response;
  try {
    response = await fetchWithTimeout(apiUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        image_base64: photo.base64,
        mime_type: photo.mimeType,
      }),
    });
  } catch (error) {
    console.error("Falha ao conectar à API visual configurada:", error);
    throw new HttpError(503, "A verificação das fotos está indisponível. O anúncio não foi publicado.");
  }

  if (!response.ok) {
    console.error("API visual configurada retornou HTTP", response.status);
    throw new HttpError(503, "A verificação das fotos está indisponível. O anúncio não foi publicado.");
  }

  let result: Record<string, unknown>;
  try {
    result = await response.json();
  } catch {
    throw new HttpError(503, "A API visual retornou uma resposta inválida.");
  }
  if (typeof result.flagged !== "boolean") {
    throw new HttpError(503, "A API visual retornou um resultado inválido.");
  }
  return result.flagged ? "A foto contém conteúdo impróprio ou não permitido." : null;
}

function getImageExtension(mimeType: string) {
  const extensionByType: Record<string, string> = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
  };
  return extensionByType[mimeType];
}

type ModerationJob = {
  adminClient: ReturnType<typeof createClient>;
  userId: string;
  adId: string;
  jobId: string;
  title: string;
  category: string;
  description: string;
  keptImageUrls: string[];
  keptPhotos: Photo[];
  newPhotos: Photo[];
  pendingPhotoPaths: string[];
  retrying: boolean;
  openAiKey: string;
  visualModerationUrl: string | undefined;
  visualModerationKey: string;
};

function getOwnedAdPhotoPath(imageUrl: string, userId: string, supabaseUrl: string) {
  const prefix = `${supabaseUrl.replace(/\/+$/, "")}/storage/v1/object/public/${PHOTO_BUCKET}/`;
  if (!imageUrl.startsWith(prefix)) return null;
  try {
    const path = decodeURIComponent(imageUrl.slice(prefix.length).split(/[?#]/, 1)[0]);
    return path.startsWith(`${userId}/`) && !path.split("/").includes("..") ? path : null;
  } catch {
    return null;
  }
}

async function loadPhotoFromStorage(
  adminClient: ReturnType<typeof createClient>,
  bucket: string,
  path: string,
  userId: string,
): Promise<Photo> {
  if (!path.startsWith(`${userId}/`) || path.split("/").includes("..")) {
    throw new Error("A fila de moderação contém um caminho de foto inválido.");
  }
  const { data: file, error } = await adminClient.storage.from(bucket).download(path);
  if (error || !file) {
    throw new Error(`Não foi possível carregar uma foto para nova moderação: ${error?.message || "arquivo não encontrado"}`);
  }
  const mimeType = file.type.split(";")[0].trim().toLowerCase();
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!ALLOWED_MIME_TYPES.has(mimeType) || bytes.length > MAX_PHOTO_SIZE || !matchesImageSignature(bytes, mimeType)) {
    throw new Error("Uma foto na fila de moderação está inválida.");
  }
  return { bytes, mimeType, base64: bytesToBase64(bytes) };
}

async function removePendingPhotoFiles(
  adminClient: ReturnType<typeof createClient>,
  paths: string[],
) {
  if (!paths.length) return true;
  const { error } = await adminClient.storage.from(PENDING_PHOTO_BUCKET).remove(paths);
  if (error) {
    console.error("Falha ao remover fotos temporárias da moderação:", error.message);
    return false;
  }
  return true;
}

async function removeRetryQueueEntry(
  adminClient: ReturnType<typeof createClient>,
  adId: string,
  jobId: string,
) {
  const { data: queueEntry, error: lookupError } = await adminClient
    .from("moderation_retry_queue")
    .select("pending_photo_paths")
    .eq("ad_id", adId)
    .eq("job_id", jobId)
    .maybeSingle();
  if (lookupError) throw new Error(`Não foi possível consultar a fila de moderação: ${lookupError.message}`);
  if (!queueEntry) return;

  const { data: removedEntry, error: removeError } = await adminClient
    .from("moderation_retry_queue")
    .delete()
    .eq("ad_id", adId)
    .eq("job_id", jobId)
    .select("ad_id")
    .maybeSingle();
  if (removeError) throw new Error(`Não foi possível concluir a tentativa enfileirada: ${removeError.message}`);
  if (removedEntry) {
    await removePendingPhotoFiles(adminClient, queueEntry.pending_photo_paths || []);
  }
}

async function persistPendingPhotosForReview(
  job: ModerationJob,
  supabaseUrl: string,
) {
  const photoPaths = job.keptImageUrls.map((url) => {
    const path = getOwnedAdPhotoPath(url, job.userId, supabaseUrl);
    if (!path) throw new Error("Não foi possível validar as fotos mantidas para moderação.");
    return path;
  });
  const { data: previousQueue, error: previousQueueError } = await job.adminClient
    .from("moderation_retry_queue")
    .select("job_id,pending_photo_paths")
    .eq("ad_id", job.adId)
    .maybeSingle();
  if (previousQueueError) {
    throw new Error(`Não foi possível preparar a fila de moderação: ${previousQueueError.message}`);
  }

  const pendingPhotoPaths: string[] = [];
  try {
    for (const photo of job.newPhotos) {
      const path = `${job.userId}/${job.jobId}/${crypto.randomUUID()}.${getImageExtension(photo.mimeType)}`;
      const { error } = await job.adminClient.storage.from(PENDING_PHOTO_BUCKET).upload(path, photo.bytes, {
        contentType: photo.mimeType,
        cacheControl: "3600",
        upsert: false,
      });
      if (error) throw new Error(`Não foi possível guardar uma foto para moderação: ${error.message}`);
      pendingPhotoPaths.push(path);
    }

    const queuedAt = new Date();
    const { error: queueError } = await job.adminClient.from("moderation_retry_queue").upsert({
      ad_id: job.adId,
      job_id: job.jobId,
      photo_paths: photoPaths,
      pending_photo_paths: pendingPhotoPaths,
      attempt_count: 0,
      moderated_photo_count: 0,
      review_hold: true,
      next_attempt_at: new Date().toISOString(),
      lease_until: null,
      updated_at: queuedAt.toISOString(),
    }, { onConflict: "ad_id" });
    if (queueError) throw new Error(`Não foi possível guardar as fotos para revisão: ${queueError.message}`);

    if (previousQueue && previousQueue.job_id !== job.jobId) {
      const replacedPaths = (previousQueue.pending_photo_paths || []).filter(
        (path: string) => !pendingPhotoPaths.includes(path),
      );
      await removePendingPhotoFiles(job.adminClient, replacedPaths);
    }
    return pendingPhotoPaths;
  } catch (error) {
    await removePendingPhotoFiles(job.adminClient, pendingPhotoPaths);
    throw error;
  }
}

async function enqueueModerationRetry(job: ModerationJob) {
  const { data: activeAd, error: activeAdError } = await job.adminClient
    .from("ads")
    .select("id")
    .eq("id", job.adId)
    .eq("moderation_job_id", job.jobId)
    .eq("moderation_status", "pending")
    .maybeSingle();
  if (activeAdError) throw new Error(`Não foi possível confirmar a moderação pendente: ${activeAdError.message}`);
  if (!activeAd) return false;

  const supabaseUrl = Deno.env.get("SUPABASE_URL")?.replace(/\/+$/, "");
  if (!supabaseUrl) throw new Error("A URL do Supabase não está configurada.");
  const photoPaths = job.keptImageUrls.map((url) => {
    const path = getOwnedAdPhotoPath(url, job.userId, supabaseUrl);
    if (!path) throw new Error("Não foi possível validar as fotos mantidas para nova moderação.");
    return path;
  });

  const stagedPaths: string[] = [];
  const pendingPhotoPaths = [...job.pendingPhotoPaths];
  try {
    if (!job.retrying && !pendingPhotoPaths.length) {
      for (const photo of job.newPhotos) {
        const path = `${job.userId}/${job.jobId}/${crypto.randomUUID()}.${getImageExtension(photo.mimeType)}`;
        const { error } = await job.adminClient.storage.from(PENDING_PHOTO_BUCKET).upload(path, photo.bytes, {
          contentType: photo.mimeType,
          cacheControl: "3600",
          upsert: false,
        });
        if (error) throw new Error(`Não foi possível guardar uma foto para nova verificação: ${error.message}`);
        stagedPaths.push(path);
        pendingPhotoPaths.push(path);
      }

      const { data: previousQueue, error: previousQueueError } = await job.adminClient
        .from("moderation_retry_queue")
        .select("job_id,pending_photo_paths")
        .eq("ad_id", job.adId)
        .maybeSingle();
      if (previousQueueError) throw new Error(`Não foi possível preparar a fila de nova verificação: ${previousQueueError.message}`);

      const queuedAt = new Date();
      const { error: queueError } = await job.adminClient.from("moderation_retry_queue").upsert({
        ad_id: job.adId,
        job_id: job.jobId,
        photo_paths: photoPaths,
        pending_photo_paths: pendingPhotoPaths,
        attempt_count: 0,
        moderated_photo_count: 0,
        review_hold: false,
        next_attempt_at: new Date(queuedAt.getTime() + 30_000).toISOString(),
        lease_until: null,
        updated_at: queuedAt.toISOString(),
      }, { onConflict: "ad_id" });
      if (queueError) throw new Error(`Não foi possível agendar nova verificação automática: ${queueError.message}`);

      if (previousQueue && previousQueue.job_id !== job.jobId) {
        const replacedPaths = (previousQueue.pending_photo_paths || []).filter(
          (path: string) => !pendingPhotoPaths.includes(path),
        );
        await removePendingPhotoFiles(job.adminClient, replacedPaths);
      }
    }
    return true;
  } catch (error) {
    await removePendingPhotoFiles(job.adminClient, stagedPaths);
    throw error;
  }
}

async function moderatePendingAd(job: ModerationJob): Promise<boolean> {
  const uploadedObjectPaths: string[] = [];
  const failureReason = "Nova tentativa automática: a verificação teve uma falha temporária. Vamos tentar novamente sem precisar editar o anúncio.";

  try {
    let reason = detectTextViolation(job.title, job.description);
    if (!reason) {
      const moderationInput: Array<Record<string, unknown>> = [
        {
          type: "text",
          text: `Título: ${job.title}\nCategoria: ${job.category}\nDescrição: ${job.description}\nTexto normalizado: ${
            normalizeForModeration(`${job.title}\n${job.description}`)
          }`,
        },
        ...[...job.keptPhotos, ...job.newPhotos].map(photo => ({
          type: "image_url",
          image_url: { url: `data:${photo.mimeType};base64,${photo.base64}` },
        })),
      ];
      reason = await runOpenAiModeration(moderationInput, job.openAiKey);
    }

    const visualModerationUrl = job.visualModerationUrl;
    if (!reason && visualModerationUrl) {
      const visualReasons = await Promise.all(
        [...job.keptPhotos, ...job.newPhotos].map(photo =>
          runVisualHook(photo, visualModerationUrl, job.visualModerationKey)
        ),
      );
      reason = visualReasons.find(Boolean) || null;
    }

    const { data: activeAd, error: activeAdError } = await job.adminClient
      .from("ads")
      .select("id")
      .eq("id", job.adId)
      .eq("moderation_job_id", job.jobId)
      .maybeSingle();
    if (activeAdError) throw new Error(`Não foi possível confirmar o anúncio pendente: ${activeAdError.message}`);
    if (!activeAd) return true;

    if (reason) {
      const { error: logError } = await job.adminClient.from("moderation_logs").insert({
        user_id: job.userId,
        ad_id: job.adId,
        decision: "blocked",
        reason,
      });
      if (logError) throw new Error(`Não foi possível registrar o bloqueio: ${logError.message}`);

      const { error: updateError } = await job.adminClient
        .from("ads")
        .update({
          moderation_status: "blocked",
          moderation_reason: reason,
          moderated_at: new Date().toISOString(),
          moderation_job_id: null,
        })
        .eq("id", job.adId)
        .eq("moderation_job_id", job.jobId);
      if (updateError) throw new Error(`Não foi possível atualizar o status bloqueado: ${updateError.message}`);
      return true;
    }

    const uploadResults = await Promise.all(job.newPhotos.map(async (photo) => {
      const objectPath = `${job.userId}/${crypto.randomUUID()}.${getImageExtension(photo.mimeType)}`;
      const { error: uploadError } = await job.adminClient.storage
        .from(PHOTO_BUCKET)
        .upload(objectPath, photo.bytes, {
          contentType: photo.mimeType,
          cacheControl: "31536000",
          upsert: false,
        });
      if (uploadError) return { error: uploadError, publicUrl: null };

      uploadedObjectPaths.push(objectPath);
      const { data: publicUrl } = job.adminClient.storage.from(PHOTO_BUCKET).getPublicUrl(objectPath);
      return { error: null, publicUrl: publicUrl.publicUrl };
    }));
    const failedUpload = uploadResults.find(result => result.error);
    if (failedUpload) throw new Error(`Não foi possível salvar uma foto aprovada: ${failedUpload.error?.message}`);

    const imageUrls = [
      ...job.keptImageUrls,
      ...uploadResults.map(result => result.publicUrl).filter((url): url is string => Boolean(url)),
    ];
    const { data: approvedAd, error: updateError } = await job.adminClient
      .from("ads")
      .update({
        image_url: imageUrls[0] || null,
        image_urls: imageUrls,
        moderation_status: "approved",
        moderation_reason: null,
        moderated_at: new Date().toISOString(),
        moderation_job_id: null,
      })
      .eq("id", job.adId)
      .eq("moderation_job_id", job.jobId)
      .select("id")
      .maybeSingle();
    if (updateError) throw new Error(`Não foi possível publicar o anúncio aprovado: ${updateError.message}`);
    if (!approvedAd) {
      if (uploadedObjectPaths.length > 0) {
        const { error: cleanupError } = await job.adminClient.storage.from(PHOTO_BUCKET).remove(uploadedObjectPaths);
        if (cleanupError) console.error("Falha ao remover fotos de um anúncio alterado durante a moderação:", cleanupError.message);
      }
      return true;
    }
    try {
      await removeRetryQueueEntry(job.adminClient, job.adId, job.jobId);
    } catch (cleanupError) {
      console.error("Anúncio aprovado, mas as fotos temporárias não foram removidas:", cleanupError);
    }
    return true;
  } catch (error) {
    console.error("Falha ao concluir a moderação em segundo plano:", error);

    if (uploadedObjectPaths.length > 0) {
      const { error: cleanupError } = await job.adminClient.storage.from(PHOTO_BUCKET).remove(uploadedObjectPaths);
      if (cleanupError) console.error("Falha ao remover fotos do anúncio pendente:", cleanupError.message);
    }

    let retryScheduled = job.retrying;
    if (!job.retrying) {
      try {
        retryScheduled = await enqueueModerationRetry(job);
      } catch (retryError) {
        console.error("Falha ao agendar nova verificação automática:", retryError);
      }
    }
    const visibleFailureReason = retryScheduled
      ? failureReason
      : "A verificação automática falhou e não foi possível agendar uma nova tentativa. Tente novamente mais tarde.";
    const { error: updateError } = await job.adminClient
      .from("ads")
      .update({ moderation_reason: visibleFailureReason })
      .eq("id", job.adId)
      .eq("moderation_job_id", job.jobId)
      .eq("moderation_status", "pending");
    if (updateError) console.error("Falha ao informar a falha da verificação:", updateError.message);

    const { error: logError } = await job.adminClient.from("moderation_logs").insert({
      user_id: job.userId,
      ad_id: job.adId,
      decision: "error",
      reason: visibleFailureReason,
    });
    if (logError) console.error("Falha ao registrar erro de moderação:", logError.message);
    return false;
  }
}

async function processModerationRetries(
  adminClient: ReturnType<typeof createClient>,
  openAiKey: string,
) {
  const { data: jobs, error: claimError } = await adminClient.rpc("claim_moderation_retry_jobs", {
    p_limit: 5,
  });
  if (claimError) throw new Error(`Não foi possível reservar tentativas de moderação: ${claimError.message}`);

  for (const queuedJob of jobs || []) {
    try {
      const { data: retryDetails, error: retryDetailsError } = await adminClient
        .from("moderation_retry_queue")
        .select("pending_photo_paths")
        .eq("ad_id", queuedJob.ad_id)
        .eq("job_id", queuedJob.job_id)
        .maybeSingle();
      if (retryDetailsError) throw new Error(`Não foi possível carregar as fotos temporárias da fila: ${retryDetailsError.message}`);
      if (!retryDetails) continue;

      const { data: ad, error: adError } = await adminClient
        .from("ads")
        .select("id,user_id,title,category,description,image_url,image_urls,moderation_status,moderation_job_id")
        .eq("id", queuedJob.ad_id)
        .eq("moderation_status", "pending")
        .eq("moderation_job_id", queuedJob.job_id)
        .maybeSingle();
      if (adError) throw new Error(`Não foi possível carregar o anúncio pendente: ${adError.message}`);
      if (!ad || !ad.user_id) {
        await removeRetryQueueEntry(adminClient, queuedJob.ad_id, queuedJob.job_id);
        continue;
      }

      const paths = Array.isArray(queuedJob.photo_paths) ? queuedJob.photo_paths : [];
      const pendingPaths = Array.isArray(retryDetails.pending_photo_paths)
        ? retryDetails.pending_photo_paths
        : [];
      if (paths.length + pendingPaths.length > MAX_PHOTOS || [...paths, ...pendingPaths].some((path: unknown) =>
        typeof path !== "string" || !path.startsWith(`${ad.user_id}/`) || path.split("/").includes("..")
      )) {
        throw new Error("A fila contém caminhos de fotos inválidos.");
      }
      const keptPhotos = await Promise.all(paths.map((path: string) =>
        loadPhotoFromStorage(adminClient, PHOTO_BUCKET, path, ad.user_id)
      ));
      const newPhotos = await Promise.all(pendingPaths.map((path: string) =>
        loadPhotoFromStorage(adminClient, PENDING_PHOTO_BUCKET, path, ad.user_id)
      ));
      const imageUrls = Array.isArray(ad.image_urls) && ad.image_urls.length
        ? ad.image_urls.filter((url: unknown): url is string => typeof url === "string")
        : ad.image_url ? [ad.image_url] : [];
      const completed = await moderatePendingAd({
        adminClient,
        userId: ad.user_id,
        adId: ad.id,
        jobId: queuedJob.job_id,
        title: ad.title,
        category: ad.category,
        description: ad.description,
        keptImageUrls: imageUrls,
        keptPhotos,
        newPhotos,
        pendingPhotoPaths: pendingPaths,
        retrying: true,
        openAiKey,
        visualModerationUrl: Deno.env.get("VISUAL_MODERATION_URL"),
        visualModerationKey: Deno.env.get("VISUAL_MODERATION_API_KEY") || "",
      });

      if (completed) {
        const { data: currentAd, error: currentAdError } = await adminClient
          .from("ads")
          .select("moderation_status,moderation_job_id")
          .eq("id", queuedJob.ad_id)
          .maybeSingle();
        if (currentAdError) {
          throw new Error(`Não foi possível confirmar o resultado da moderação: ${currentAdError.message}`);
        }
        if (currentAd?.moderation_status === "blocked" && !currentAd.moderation_job_id) {
          const { error: holdError } = await adminClient
            .from("moderation_retry_queue")
            .update({
              review_hold: true,
              next_attempt_at: new Date().toISOString(),
              lease_until: null,
              updated_at: new Date().toISOString(),
            })
            .eq("ad_id", queuedJob.ad_id)
            .eq("job_id", queuedJob.job_id);
          if (holdError) throw new Error(`Não foi possível manter as fotos para revisão administrativa: ${holdError.message}`);
        } else {
          await removeRetryQueueEntry(adminClient, queuedJob.ad_id, queuedJob.job_id);
        }
      } else {
        throw new Error("A moderação automática não foi concluída; a tentativa será reagendada.");
      }
    } catch (error) {
      console.error("Falha ao processar nova tentativa de moderação:", error);
      const attemptCount = Number(queuedJob.attempt_count || 0) + 1;
      const delaySeconds = Math.min(3600, 30 * (2 ** Math.min(attemptCount, 7)));
      const { error: retryError } = await adminClient
        .from("moderation_retry_queue")
        .update({
          attempt_count: attemptCount,
          review_hold: false,
          next_attempt_at: new Date(Date.now() + delaySeconds * 1000).toISOString(),
          lease_until: null,
          updated_at: new Date().toISOString(),
        })
        .eq("ad_id", queuedJob.ad_id)
        .eq("job_id", queuedJob.job_id);
      if (retryError) console.error("Falha ao reagendar moderação automática:", retryError.message);
    }
  }
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }
  if (request.method !== "POST") {
    return jsonResponse({ error: "Use POST para enviar um anúncio." }, 405);
  }

  let adminClient: ReturnType<typeof createClient> | null = null;
  let userId: string | null = null;
  let adIdForLog: string | null = null;
  let payload: Record<string, unknown> | null = null;

  try {
    if (request.headers.get("content-type")?.includes("application/json")) {
      try {
        payload = await request.json();
      } catch {
        throw new HttpError(400, "A solicitação da fila de moderação está inválida.");
      }
      if (payload?.action === "process_retries") {
        const supabaseUrl = Deno.env.get("SUPABASE_URL")?.replace(/\/+$/, "");
        const publishableKey = getPublishableKey();
        const serviceRoleKey = getDefaultKey("SUPABASE_SERVICE_ROLE_KEY");
        const openAiKey = Deno.env.get("OPENAI_API_KEY");
        if (!supabaseUrl || !publishableKey || !serviceRoleKey || !openAiKey) {
          throw new HttpError(503, "A fila de moderação não está configurada corretamente.");
        }
        adminClient = createClient(supabaseUrl, serviceRoleKey, {
          auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
        });
        const retrySecret = request.headers.get("x-moderation-retry-secret") || "";
        const { data: isAuthorized, error: authorizationError } = await adminClient.rpc(
          "is_moderation_retry_secret",
          { candidate: retrySecret },
        );
        if (authorizationError) {
          console.error("Falha ao validar segredo da fila de moderação:", authorizationError.message);
          throw new HttpError(503, "Não foi possível validar a fila de moderação.");
        }
        if (isAuthorized !== true) throw new HttpError(401, "A fila de moderação não está autorizada.");

        const retryWork = processModerationRetries(adminClient, openAiKey)
          .catch((error) => console.error("Falha ao processar a fila automática de moderação:", error));
        EdgeRuntime.waitUntil(retryWork);
        return jsonResponse({ accepted: true }, 202);
      }
    }

    const authorization = request.headers.get("Authorization");
    if (!authorization?.startsWith("Bearer ")) {
      throw new HttpError(401, "Entre na sua conta para publicar ou editar anúncios.");
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")?.replace(/\/+$/, "");
    const publishableKey = getPublishableKey();
    const serviceRoleKey = getDefaultKey("SUPABASE_SERVICE_ROLE_KEY");
    const openAiKey = Deno.env.get("OPENAI_API_KEY");
    if (!supabaseUrl || !publishableKey || !serviceRoleKey) {
      throw new HttpError(503, "A função de moderação não está configurada corretamente.");
    }

    const userClient = createClient(supabaseUrl, publishableKey, {
      global: { headers: { Authorization: authorization } },
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });
    const { data: userData, error: authError } = await userClient.auth.getUser();
    if (authError || !userData.user) {
      throw new HttpError(401, "Sua sessão expirou. Entre novamente para publicar.");
    }
    userId = userData.user.id;
    adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });

    if (payload?.action === "delete-ad") {
      const requestedAdId = payload.adId;
      if (typeof requestedAdId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestedAdId)
      ) {
        throw new HttpError(400, "O anúncio selecionado não é válido.");
      }
      const { data: ad, error: adError } = await adminClient
        .from("ads")
        .select("id,user_id,image_url,image_urls")
        .eq("id", requestedAdId)
        .eq("user_id", userId)
        .maybeSingle();
      if (adError) {
        console.error("Falha ao carregar anúncio para exclusão:", adError.message);
        throw new HttpError(500, "Não foi possível carregar o anúncio selecionado.");
      }
      if (!ad) throw new HttpError(404, "O anúncio não existe ou não pertence à sua conta.");

      const { data: retryJob, error: retryJobError } = await adminClient
        .from("moderation_retry_queue")
        .select("pending_photo_paths")
        .eq("ad_id", ad.id)
        .maybeSingle();
      if (retryJobError) throw new HttpError(500, "Não foi possível carregar as fotos temporárias do anúncio.");
      const pendingPhotoPaths = retryJob?.pending_photo_paths || [];
      if (pendingPhotoPaths.some((path: unknown) =>
        typeof path !== "string" || !path.startsWith(`${userData.user.id}/`) || path.split("/").includes("..")
      )) {
        throw new HttpError(409, "Não foi possível validar as fotos temporárias do anúncio.");
      }
      const imageUrls = Array.isArray(ad.image_urls) ? ad.image_urls : [];
      const photoPaths = [...new Set([
        ...imageUrls,
        ...(ad.image_url ? [ad.image_url] : []),
      ])]
        .filter((url): url is string => typeof url === "string")
        .map((url) => getOwnedAdPhotoPath(url, userData.user.id, supabaseUrl))
        .filter((path): path is string => Boolean(path));
      if (photoPaths.length) {
        const { error: photoError } = await adminClient.storage.from(PHOTO_BUCKET).remove(photoPaths);
        if (photoError) {
          console.error("Falha ao remover fotos do anúncio:", photoError.message);
          throw new HttpError(500, "Não foi possível remover as fotos do anúncio.");
        }
      }
      if (!await removePendingPhotoFiles(adminClient, pendingPhotoPaths)) {
        throw new HttpError(500, "Não foi possível remover todas as fotos temporárias do anúncio.");
      }

      const { data: deletedAd, error: deleteError } = await adminClient
        .from("ads")
        .delete()
        .eq("id", ad.id)
        .eq("user_id", userId)
        .select("id")
        .maybeSingle();
      if (deleteError) {
        console.error("Falha ao excluir anúncio:", deleteError.message);
        throw new HttpError(500, "Não foi possível excluir o anúncio.");
      }
      if (!deletedAd) throw new HttpError(404, "O anúncio não existe ou não pertence à sua conta.");
      return jsonResponse({ deleted: true });
    }

    if (!openAiKey) {
      throw new HttpError(503, "A verificação automática está indisponível. O anúncio não foi publicado.");
    }

    const contentLength = Number(request.headers.get("Content-Length") || 0);
    if (contentLength > 17 * 1024 * 1024) {
      throw new HttpError(413, "O envio excede o limite de tamanho permitido.");
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      throw new HttpError(400, "O formulário do anúncio está inválido.");
    }

    const rawAd = form.get("ad");
    if (typeof rawAd !== "string") {
      throw new HttpError(400, "Os dados do anúncio não foram enviados.");
    }
    let submitted: Record<string, unknown>;
    try {
      submitted = JSON.parse(rawAd);
    } catch {
      throw new HttpError(400, "Os dados do anúncio estão em formato inválido.");
    }

    const title = typeof submitted.title === "string" ? submitted.title.trim() : "";
    const category = typeof submitted.category === "string" ? submitted.category.trim() : "";
    const description = typeof submitted.description === "string" ? submitted.description.trim() : "";
    const location = typeof submitted.location === "string" ? submitted.location.trim() : "";
    const seller = typeof submitted.seller === "string" ? submitted.seller.trim() : "";
    const phone = typeof submitted.phone === "string" ? submitted.phone.trim() : "";
    const price = Number(submitted.price);
    const adId = submitted.id === null || submitted.id === undefined || submitted.id === ""
      ? null
      : String(submitted.id);
    adIdForLog = adId;

    if (!title || title.length > 80) throw new HttpError(400, "O título deve ter até 80 caracteres.");
    if (!description || description.length > 350) {
      throw new HttpError(400, "A descrição deve ter entre 1 e 350 caracteres.");
    }
    if (!category || category.length > 100) throw new HttpError(400, "A categoria do anúncio é inválida.");
    if (!location || location.length > 120) throw new HttpError(400, "A localidade do anúncio é inválida.");
    if (!seller || seller.length > 100) throw new HttpError(400, "Informe um nome válido para o anúncio.");
    if (!phone || phone.length > 30) throw new HttpError(400, "Informe um telefone válido para o anúncio.");
    if (!Number.isFinite(price) || price < 0) throw new HttpError(400, "O preço informado é inválido.");
    if (adId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(adId)) {
      throw new HttpError(400, "O identificador do anúncio é inválido.");
    }

    if (!adId) {
      const { data: accountPlan, error: accountPlanError } = await adminClient
        .from("account_plans")
        .select("plan")
        .eq("user_id", userId)
        .maybeSingle();
      if (accountPlanError) {
        console.error("Falha ao carregar o plano da conta:", accountPlanError.message);
        throw new HttpError(503, "Não foi possível verificar seu plano. Atualize o supabase_setup.sql no projeto.");
      }

      const plan = accountPlan?.plan === "featured"
        ? "featured"
        : accountPlan?.plan === "partner"
          ? "partner"
          : "free";
      const adLimit = plan === "featured" ? 150 : plan === "partner" ? 50 : 3;
      const { count, error: adCountError } = await adminClient
        .from("ads")
        .select("id", { count: "exact", head: true })
        .eq("user_id", userId);
      if (adCountError) {
        console.error("Falha ao verificar o limite de anúncios da conta:", adCountError.message);
        throw new HttpError(500, "Não foi possível verificar quantos anúncios sua conta possui.");
      }
      if ((count || 0) >= adLimit) {
        const code = `${plan}_plan_limit`;
        const message = plan === "featured"
          ? "O Plano Loja Destaque permite até 150 anúncios ativos."
          : plan === "partner"
            ? "O Plano Loja Parceira permite até 50 anúncios. Conheça o Plano Loja Destaque para ampliar seu catálogo."
            : "O Plano Loja Grátis permite até 3 anúncios cadastrados. Conheça os planos para ampliar seu catálogo.";
        throw new HttpError(403, message, code);
      }
    }

    const keptImageUrls = submitted.kept_image_urls;
    if (!Array.isArray(keptImageUrls) || keptImageUrls.some(url => typeof url !== "string")) {
      throw new HttpError(400, "A lista de fotos mantidas é inválida.");
    }

    const rawFiles = form.getAll("images");
    const newFiles: File[] = [];
    for (const value of rawFiles) {
      if (!(value instanceof File) || value.size === 0) {
        throw new HttpError(422, "Uma das fotos enviadas está vazia ou inválida.");
      }
      if (!ALLOWED_MIME_TYPES.has(value.type)) {
        throw new HttpError(422, "Use somente fotos JPEG, PNG, WEBP ou GIF.");
      }
      if (value.size > MAX_PHOTO_SIZE) {
        throw new HttpError(422, "Cada foto deve ter no máximo 5 MB.");
      }
      newFiles.push(value);
    }
    if (keptImageUrls.length + newFiles.length > MAX_PHOTOS) {
      throw new HttpError(422, "Cada anúncio pode ter no máximo 3 fotos.");
    }

    let existingImages: string[] = [];
    if (adId) {
      const { data: existingAd, error: existingError } = await adminClient
        .from("ads")
        .select("id,user_id,image_urls,image_url")
        .eq("id", adId)
        .eq("user_id", userId)
        .maybeSingle();
      if (existingError) {
        console.error("Falha ao localizar anúncio para edição:", existingError.message);
        throw new HttpError(500, "Não foi possível localizar o anúncio para edição.");
      }
      if (!existingAd) throw new HttpError(404, "Esse anúncio não pertence à sua conta.");
      existingImages = Array.isArray(existingAd.image_urls) && existingAd.image_urls.length
        ? existingAd.image_urls.filter(Boolean)
        : (existingAd.image_url ? [existingAd.image_url] : []);
      if (keptImageUrls.some(url => !existingImages.includes(url))) {
        throw new HttpError(403, "Uma das fotos não pertence a este anúncio.");
      }
    } else if (keptImageUrls.length > 0) {
      throw new HttpError(400, "Um anúncio novo não pode reutilizar fotos de outro anúncio.");
    }

    const publicImagePrefix = `${supabaseUrl}/storage/v1/object/public/${PHOTO_BUCKET}/`;
    const validateOwnedImageUrl = (url: string) => {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new HttpError(400, "Uma das fotos do anúncio tem endereço inválido.");
      }
      if (
        parsed.origin !== new URL(supabaseUrl).origin ||
        !parsed.href.startsWith(publicImagePrefix) ||
        !parsed.pathname.startsWith(`/storage/v1/object/public/${PHOTO_BUCKET}/${userId}/`)
      ) {
        throw new HttpError(403, "Uma das fotos não pertence à sua conta.");
      }
    };
    for (const url of keptImageUrls) validateOwnedImageUrl(url);

    const newPhotos: Photo[] = [];
    for (const file of newFiles) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!matchesImageSignature(bytes, file.type)) {
        throw new HttpError(422, "O conteúdo de uma foto não corresponde ao formato declarado.");
      }
      newPhotos.push({ bytes, mimeType: file.type, base64: bytesToBase64(bytes) });
    }

    const keptPhotos = await Promise.all(keptImageUrls.map(async (url): Promise<Photo> => {
      const response = await fetchWithTimeout(url, { method: "GET" });
      if (!response.ok) {
        throw new HttpError(503, "Não foi possível verificar uma foto já publicada.");
      }
      const mimeType = (response.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
      if (!ALLOWED_MIME_TYPES.has(mimeType)) {
        throw new HttpError(422, "Uma das fotos mantidas tem um formato não permitido.");
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > MAX_PHOTO_SIZE || !matchesImageSignature(bytes, mimeType)) {
        throw new HttpError(422, "Uma das fotos mantidas excede o limite ou tem formato inválido.");
      }
      return { bytes, mimeType, base64: bytesToBase64(bytes) };
    }));

    const jobId = crypto.randomUUID();
    const row = {
      title,
      category,
      price,
      description,
      location,
      seller,
      phone,
      image_url: keptImageUrls[0] || null,
      image_urls: keptImageUrls,
      user_id: userId,
      moderation_status: "pending",
      moderation_reason: null,
      moderated_at: null,
      moderation_job_id: jobId,
    };

    const saveResult = adId
      ? await adminClient.from("ads").update(row).eq("id", adId).eq("user_id", userId).select("*").maybeSingle()
      : await adminClient.from("ads").insert(row).select("*").single();
    const planLimitError = saveResult.error?.message.match(/AD_PLAN_LIMIT:(free|partner|featured):(3|50|150)/);
    if (planLimitError) {
      const plan = planLimitError[1];
      const code = `${plan}_plan_limit`;
      const message = plan === "featured"
        ? "O Plano Loja Destaque permite até 150 anúncios ativos."
        : plan === "partner"
          ? "O Plano Loja Parceira permite até 50 anúncios. Conheça o Plano Loja Destaque para ampliar seu catálogo."
          : "O Plano Loja Grátis permite até 3 anúncios cadastrados. Conheça os planos para ampliar seu catálogo.";
      throw new HttpError(403, message, code);
    }
    if (saveResult.error || !saveResult.data) {
      console.error("Falha ao salvar anúncio pendente:", saveResult.error?.message || "registro não encontrado");
      throw new HttpError(500, "Não foi possível criar o anúncio para verificação.");
    }
    adIdForLog = saveResult.data.id;

    const reviewJob: ModerationJob = {
      adminClient,
      userId,
      adId: saveResult.data.id,
      jobId,
      title,
      category,
      description,
      keptImageUrls,
      keptPhotos,
      newPhotos,
      pendingPhotoPaths: [],
      retrying: false,
      openAiKey,
      visualModerationUrl: Deno.env.get("VISUAL_MODERATION_URL"),
      visualModerationKey: Deno.env.get("VISUAL_MODERATION_API_KEY") || "",
    };
    let pendingPhotoPaths: string[];
    try {
      pendingPhotoPaths = await persistPendingPhotosForReview(reviewJob, supabaseUrl);
    } catch (error) {
      console.error("Falha ao preparar as fotos para revisão administrativa:", error);
      const { error: updateError } = await adminClient
        .from("ads")
        .update({
          moderation_status: "blocked",
          moderation_reason: "Não foi possível guardar as fotos para revisão. Edite e envie o anúncio novamente.",
          moderated_at: new Date().toISOString(),
          moderation_job_id: null,
        })
        .eq("id", saveResult.data.id)
        .eq("moderation_job_id", jobId);
      if (updateError) console.error("Falha ao atualizar o anúncio após erro ao guardar fotos:", updateError.message);
      throw new HttpError(503, "Não foi possível guardar as fotos para moderação. Tente enviar o anúncio novamente.");
    }

    EdgeRuntime.waitUntil(moderatePendingAd({
      ...reviewJob,
      pendingPhotoPaths,
    }));

    return jsonResponse({ ad: saveResult.data }, 202);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof HttpError
      ? error.message
      : "Não foi possível verificar ou publicar o anúncio. Ele não foi publicado.";
    console.error("Falha na função de moderação:", error);

    if (adminClient && userId && status >= 500) {
      const { error: logError } = await adminClient.from("moderation_logs").insert({
        user_id: userId,
        ad_id: adIdForLog,
        decision: "error",
        reason: "Falha na verificação ou publicação do anúncio.",
      });
      if (logError) console.error("Falha ao gravar erro de moderação:", logError.message);
    }

    return jsonResponse(
      error instanceof HttpError && error.code ? { error: message, code: error.code } : { error: message },
      status,
    );
  }
});
