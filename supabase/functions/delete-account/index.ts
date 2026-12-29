import { createClient } from "npm:@supabase/supabase-js@2";

const STORAGE_BUCKETS = ["ad-photos", "profile-photos"];
const STORAGE_PAGE_SIZE = 100;
const STORAGE_DELETE_BATCH_SIZE = 100;
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, accept, content-type",
};

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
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

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

async function listUserStorageObjects(
  adminClient: ReturnType<typeof createClient>,
  bucket: string,
  userId: string,
) {
  const objectPaths = new Set<string>();

  async function collectFolder(folder: string, depth: number): Promise<void> {
    if (depth > 10) {
      throw new HttpError(500, "A estrutura das fotos da conta é inválida.");
    }

    let offset = 0;
    while (true) {
      const { data: entries, error } = await adminClient.storage
        .from(bucket)
        .list(folder, {
          limit: STORAGE_PAGE_SIZE,
          offset,
          sortBy: { column: "name", order: "asc" },
        });
      if (error) {
        console.error(`Falha ao listar arquivos do bucket ${bucket}:`, error);
        throw new HttpError(500, "Não foi possível localizar todas as fotos da conta. Tente novamente.");
      }

      for (const entry of entries) {
        if (!entry.name || entry.name === "." || entry.name === ".." || entry.name.includes("/")) {
          throw new HttpError(500, "Um dos arquivos da conta tem um caminho inválido.");
        }
        const path = `${folder}/${entry.name}`;
        if (entry.id) {
          if (!path.startsWith(`${userId}/`)) {
            throw new HttpError(500, "Um dos arquivos não pertence à conta que está sendo excluída.");
          }
          objectPaths.add(path);
        } else {
          await collectFolder(path, depth + 1);
        }
      }

      if (entries.length < STORAGE_PAGE_SIZE) break;
      offset += entries.length;
    }
  }

  await collectFolder(userId, 0);
  return [...objectPaths];
}

async function removeStorageObjects(
  adminClient: ReturnType<typeof createClient>,
  bucket: string,
  objectPaths: string[],
) {
  for (let offset = 0; offset < objectPaths.length; offset += STORAGE_DELETE_BATCH_SIZE) {
    const batch = objectPaths.slice(offset, offset + STORAGE_DELETE_BATCH_SIZE);
    const { error } = await adminClient.storage.from(bucket).remove(batch);
    if (error) {
      console.error(`Falha ao remover fotos do bucket ${bucket}:`, error);
      throw new HttpError(500, "Não foi possível remover todas as fotos. Tente excluir a conta novamente.");
    }
  }
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }
  if (request.method !== "POST") {
    return jsonResponse({ error: "Use POST para excluir a conta." }, 405);
  }

  try {
    const authorization = request.headers.get("Authorization");
    if (!authorization?.startsWith("Bearer ")) {
      throw new HttpError(401, "Entre na sua conta para excluir seus dados.");
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")?.replace(/\/+$/, "");
    const publishableKey = getPublishableKey();
    const serviceRoleKey = getDefaultKey("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !publishableKey || !serviceRoleKey) {
      throw new HttpError(503, "A função de exclusão de conta não está configurada corretamente.");
    }

    const userClient = createClient(supabaseUrl, publishableKey, {
      global: { headers: { Authorization: authorization } },
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });
    const { data: userData, error: authError } = await userClient.auth.getUser();
    if (authError || !userData.user) {
      throw new HttpError(401, "Sua sessão expirou. Entre novamente antes de excluir a conta.");
    }

    const userId = userData.user.id;
    const adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });

    const [
      { data: ownedAds, error: adsReadError },
      adPhotoPaths,
      profilePhotoPaths,
    ] = await Promise.all([
      adminClient.from("ads").select("id").eq("user_id", userId),
      listUserStorageObjects(adminClient, STORAGE_BUCKETS[0], userId),
      listUserStorageObjects(adminClient, STORAGE_BUCKETS[1], userId),
    ]);
    if (adsReadError) {
      console.error("Falha ao localizar anúncios da conta:", adsReadError);
      throw new HttpError(500, "Não foi possível localizar todos os dados da conta.");
    }

    await removeStorageObjects(adminClient, STORAGE_BUCKETS[0], adPhotoPaths);
    await removeStorageObjects(adminClient, STORAGE_BUCKETS[1], profilePhotoPaths);

    const adIds = (ownedAds || []).map(ad => ad.id);
    const { error: logByUserError } = await adminClient
      .from("moderation_logs")
      .delete()
      .eq("user_id", userId);
    if (logByUserError) {
      console.error("Falha ao remover registros de moderação da conta:", logByUserError);
      throw new HttpError(500, "Não foi possível remover todos os registros da conta.");
    }
    if (adIds.length > 0) {
      const { error: logByAdError } = await adminClient
        .from("moderation_logs")
        .delete()
        .in("ad_id", adIds);
      if (logByAdError) {
        console.error("Falha ao remover registros de moderação dos anúncios:", logByAdError);
        throw new HttpError(500, "Não foi possível remover todos os registros da conta.");
      }
    }

    const { error: adsDeleteError } = await adminClient
      .from("ads")
      .delete()
      .eq("user_id", userId);
    if (adsDeleteError) {
      console.error("Falha ao remover anúncios da conta:", adsDeleteError);
      throw new HttpError(500, "Não foi possível remover todos os anúncios da conta.");
    }

    const { error: profileDeleteError } = await adminClient
      .from("user_profiles")
      .delete()
      .eq("user_id", userId);
    if (profileDeleteError) {
      console.error("Falha ao remover o perfil da conta:", profileDeleteError);
      throw new HttpError(500, "Não foi possível remover o perfil da conta.");
    }

    const { error: authDeleteError } = await adminClient.auth.admin.deleteUser(userId);
    if (authDeleteError) {
      console.error("Falha ao remover a conta de autenticação:", authDeleteError);
      throw new HttpError(500, "Os dados foram removidos, mas não foi possível excluir a conta. Tente novamente.");
    }

    return jsonResponse({ deleted: true });
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error
      ? error.message
      : "Não foi possível concluir a exclusão da conta. Tente novamente.";
    console.error("Falha ao excluir conta e dados associados:", error);
    return jsonResponse({ error: message }, status);
  }
});
