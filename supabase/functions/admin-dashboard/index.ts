import { createClient } from "npm:@supabase/supabase-js@2";
import { deleteUserData } from "../_shared/delete-user-data.ts";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, accept, content-type",
};
const USER_PAGE_SIZE = 25;
const AUTH_PAGE_SIZE = 1000;
const USER_ID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const AD_PHOTO_BUCKET = "ad-photos";
const AD_PHOTO_DELETE_BATCH_SIZE = 100;

type AdImageRow = {
  image_url: string | null;
  image_urls: string[] | null;
};

function getAdImageUrls(ad: AdImageRow) {
  return [...new Set([
    ...(ad.image_urls || []),
    ...(ad.image_url ? [ad.image_url] : []),
  ])];
}

function getOwnedAdPhotoPath(imageUrl: string, userId: string, supabaseUrl: string) {
  const prefix = `${supabaseUrl.replace(/\/+$/, "")}/storage/v1/object/public/${AD_PHOTO_BUCKET}/`;
  if (!imageUrl.startsWith(prefix)) return null;

  const objectPath = decodeURIComponent(imageUrl.slice(prefix.length).split(/[?#]/, 1)[0]);
  return objectPath.startsWith(`${userId}/`) ? objectPath : null;
}

async function removeAdPhotoObjects(
  adminClient: ReturnType<typeof createClient>,
  objectPaths: string[],
) {
  for (let offset = 0; offset < objectPaths.length; offset += AD_PHOTO_DELETE_BATCH_SIZE) {
    const batch = objectPaths.slice(offset, offset + AD_PHOTO_DELETE_BATCH_SIZE);
    const { error } = await adminClient.storage.from(AD_PHOTO_BUCKET).remove(batch);
    if (error) throw error;
  }
}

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

async function listAllUsers(adminClient: ReturnType<typeof createClient>) {
  const users: { created_at: string; email?: string | null }[] = [];
  for (let page = 1; ; page += 1) {
    const { data, error } = await adminClient.auth.admin.listUsers({
      page,
      perPage: AUTH_PAGE_SIZE,
    });
    if (error) {
      console.error("Falha ao consultar usuários:", error);
      throw new HttpError(500, "Não foi possível carregar as estatísticas de usuários.");
    }

    users.push(...data.users);
    if (data.users.length < AUTH_PAGE_SIZE) break;
  }
  return users;
}

async function getOverview(adminClient: ReturnType<typeof createClient>) {
  const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const [users, adsCountResult, pendingCountResult, recentAdsResult] = await Promise.all([
    listAllUsers(adminClient),
    adminClient.from("ads").select("id", { count: "exact", head: true }),
    adminClient.from("ads").select("id", { count: "exact", head: true })
      .eq("moderation_status", "pending"),
    adminClient.from("ads")
      .select("id,title,created_at,moderation_status")
      .order("created_at", { ascending: false })
      .limit(5),
  ]);
  if (adsCountResult.error || pendingCountResult.error || recentAdsResult.error) {
    console.error("Falha ao carregar estatísticas de anúncios:", {
      ads: adsCountResult.error,
      pending: pendingCountResult.error,
      recent: recentAdsResult.error,
    });
    throw new HttpError(500, "Não foi possível carregar as estatísticas de anúncios.");
  }

  const recentUsers = users
    .slice()
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 5)
    .map((user) => ({ email: user.email || "", createdAt: user.created_at }));

  return {
    users: users.length,
    ads: adsCountResult.count || 0,
    pendingAds: pendingCountResult.count || 0,
    newUsersLast7Days: users.filter((user) => user.created_at >= cutoff).length,
    recentUsers,
    recentAds: (recentAdsResult.data || []).map((ad) => ({
      id: ad.id,
      title: ad.title,
      createdAt: ad.created_at,
      status: ad.moderation_status,
    })),
  };
}

function getMetricSamples(exposition: string, metricName: string) {
  const samples: { labels: Record<string, string>; value: number }[] = [];
  const samplePattern = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|NaN|[+-]?Inf)/;
  const labelPattern = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"/g;

  for (const line of exposition.split(/\r?\n/)) {
    const match = line.match(samplePattern);
    if (!match || match[1] !== metricName) continue;

    const value = Number(match[3]);
    if (!Number.isFinite(value)) continue;

    const labels: Record<string, string> = {};
    for (const labelMatch of (match[2] || "").matchAll(labelPattern)) {
      labels[labelMatch[1]] = labelMatch[2].replace(/\\(.)/g, "$1");
    }
    samples.push({ labels, value });
  }
  return samples;
}

function getDatabaseMetric(
  exposition: string,
  metricName: string,
  predicate: (labels: Record<string, string>) => boolean = () => true,
) {
  return getMetricSamples(exposition, metricName).find((sample) =>
    (!sample.labels.service_type || sample.labels.service_type === "db") &&
    predicate(sample.labels)
  )?.value ?? null;
}

async function getSystemMetrics(
  adminClient: ReturnType<typeof createClient>,
  supabaseUrl: string,
  serviceRoleKey: string,
) {
  const [metricsResponse, runtimeStatsResult] = await Promise.all([
    fetch(`${supabaseUrl}/customer/v1/privileged/metrics`, {
      headers: {
        Accept: "text/plain",
        Authorization: `Basic ${btoa(`service_role:${serviceRoleKey}`)}`,
      },
    }),
    adminClient.rpc("admin_runtime_stats"),
  ]);
  if (!metricsResponse.ok) {
    console.error("A API de métricas do Supabase respondeu com erro:", metricsResponse.status);
    throw new HttpError(503, "As métricas de infraestrutura do Supabase não estão disponíveis.");
  }
  if (runtimeStatsResult.error || !runtimeStatsResult.data) {
    console.error("Falha ao consultar o tamanho do banco e do Storage:", runtimeStatsResult.error);
    throw new HttpError(500, "Não foi possível carregar o tamanho do banco e do Storage.");
  }

  const exposition = await metricsResponse.text();
  const cpuCounters = getMetricSamples(exposition, "node_cpu_seconds_total")
    .filter((sample) => !sample.labels.service_type || sample.labels.service_type === "db")
    .map((sample) => ({
      cpu: sample.labels.cpu || "",
      mode: sample.labels.mode || "",
      seconds: sample.value,
    }));
  const stats = runtimeStatsResult.data as Record<string, unknown>;
  const numericStat = (value: unknown) => {
    const number = typeof value === "number" ? value : Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
  };

  return {
    timestamp: new Date().toISOString(),
    cpuCounters,
    memory: {
      totalBytes: getDatabaseMetric(exposition, "node_memory_MemTotal_bytes"),
      availableBytes: getDatabaseMetric(exposition, "node_memory_MemAvailable_bytes"),
    },
    disk: {
      totalBytes: getDatabaseMetric(
        exposition,
        "node_filesystem_size_bytes",
        (labels) => labels.mountpoint === "/",
      ),
      availableBytes: getDatabaseMetric(
        exposition,
        "node_filesystem_avail_bytes",
        (labels) => labels.mountpoint === "/",
      ),
    },
    databaseBytes: numericStat(stats.databaseBytes),
    storageBytes: numericStat(stats.storageBytes),
    storageObjects: numericStat(stats.storageObjects),
    activeConnections: numericStat(stats.activeConnections),
    maxConnections: numericStat(stats.maxConnections),
  };
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }
  if (request.method !== "POST") {
    return jsonResponse({ error: "Use POST para acessar o painel." }, 405);
  }

  try {
    const authorization = request.headers.get("Authorization");
    if (!authorization?.startsWith("Bearer ")) {
      throw new HttpError(401, "Entre na sua conta para acessar o painel administrativo.");
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")?.replace(/\/+$/, "");
    const publishableKey = getPublishableKey();
    const serviceRoleKey = getDefaultKey("SUPABASE_SERVICE_ROLE_KEY");
    const adminEmail = Deno.env.get("ADMIN_EMAIL")?.trim().toLowerCase();
    if (!supabaseUrl || !publishableKey || !serviceRoleKey || !adminEmail) {
      throw new HttpError(503, "O painel administrativo ainda não foi configurado no servidor.");
    }

    const userClient = createClient(supabaseUrl, publishableKey, {
      global: { headers: { Authorization: authorization } },
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });
    const { data: userData, error: authError } = await userClient.auth.getUser();
    if (authError || !userData.user) {
      throw new HttpError(401, "Sua sessão expirou. Entre novamente.");
    }
    if (
      userData.user.email?.trim().toLowerCase() !== adminEmail ||
      !userData.user.email_confirmed_at
    ) {
      throw new HttpError(403, "Esta conta não tem permissão para acessar o painel.");
    }

    const adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      throw new HttpError(400, "A solicitação do painel está inválida.");
    }
    if (!body || typeof body.action !== "string") {
      throw new HttpError(400, "Informe uma ação válida para o painel.");
    }

    if (body.action === "system-metrics") {
      return jsonResponse(await getSystemMetrics(adminClient, supabaseUrl, serviceRoleKey));
    }

    if (body.action === "overview") {
      return jsonResponse(await getOverview(adminClient));
    }

    if (body.action === "list-users") {
      const page = body.page === undefined ? 1 : body.page;
      if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 || page > 100000) {
        throw new HttpError(400, "A página solicitada não é válida.");
      }
      const { data, error } = await adminClient.auth.admin.listUsers({
        page,
        perPage: USER_PAGE_SIZE,
      });
      if (error) {
        console.error("Falha ao carregar lista de usuários:", error);
        throw new HttpError(500, "Não foi possível carregar os usuários.");
      }
      const sellerNames = new Map<string, string>();
      const accountPlans = new Map<string, string>();
      if (data.users.length > 0) {
        const userIds = data.users.map((user) => user.id);
        const [adsResult, plansResult] = await Promise.all([
          adminClient
            .from("ads")
            .select("user_id,seller")
            .in("user_id", userIds)
            .order("created_at", { ascending: false }),
          adminClient
            .from("account_plans")
            .select("user_id,plan")
            .in("user_id", userIds),
        ]);
        if (adsResult.error) {
          console.error("Falha ao carregar nomes dos vendedores:", adsResult.error);
          throw new HttpError(500, "Não foi possível carregar os nomes dos usuários.");
        }
        if (plansResult.error) {
          console.error("Falha ao carregar planos das contas:", plansResult.error);
          throw new HttpError(500, "Não foi possível carregar os planos dos usuários.");
        }
        for (const ad of adsResult.data) {
          if (ad.user_id && ad.seller?.trim() && !sellerNames.has(ad.user_id)) {
            sellerNames.set(ad.user_id, ad.seller.trim());
          }
        }
        for (const accountPlan of plansResult.data) {
          accountPlans.set(accountPlan.user_id, accountPlan.plan);
        }
      }
      return jsonResponse({
        users: data.users.map((user) => {
          const metadata = user.user_metadata;
          const metadataName = typeof metadata?.full_name === "string"
            ? metadata.full_name.trim()
            : typeof metadata?.name === "string"
              ? metadata.name.trim()
              : "";
          return {
            id: user.id,
            name: metadataName || sellerNames.get(user.id) || "",
            email: user.email || "",
            createdAt: user.created_at,
            lastSignInAt: user.last_sign_in_at,
            bannedUntil: user.banned_until,
            plan: accountPlans.get(user.id) === "partner" ? "partner" : "free",
          };
        }),
        page,
      });
    }

    if (body.action === "list-user-ads" || body.action === "set-ad-featured") {
      const userId = body.userId;
      if (typeof userId !== "string" || !USER_ID_PATTERN.test(userId)) {
        throw new HttpError(400, "O usuário selecionado não é válido.");
      }

      if (body.action === "list-user-ads") {
        const { data: ads, error: adsError } = await adminClient
          .from("ads")
          .select("id,title,category,price,location,created_at,moderation_status,image_url")
          .eq("user_id", userId)
          .order("created_at", { ascending: false });
        if (adsError) {
          console.error("Falha ao carregar anúncios do usuário:", adsError);
          throw new HttpError(500, "Não foi possível carregar os anúncios deste usuário.");
        }

        const adIds = ads.map((ad) => ad.id);
        const featuredAdIds = new Set<string>();
        if (adIds.length > 0) {
          const { data: featuredAds, error: featuredAdsError } = await adminClient
            .from("featured_ads")
            .select("ad_id")
            .in("ad_id", adIds);
          if (featuredAdsError) {
            console.error("Falha ao carregar anúncios em destaque:", featuredAdsError);
            throw new HttpError(500, "Não foi possível carregar os destaques dos anúncios.");
          }
          for (const featuredAd of featuredAds) {
            featuredAdIds.add(featuredAd.ad_id);
          }
        }
        return jsonResponse({
          ads: ads.map((ad) => ({
            id: ad.id,
            title: ad.title,
            category: ad.category || "Sem categoria",
            price: ad.price,
            location: ad.location,
            createdAt: ad.created_at,
            moderationStatus: ad.moderation_status,
            imageUrl: ad.image_url,
            featured: featuredAdIds.has(ad.id),
          })),
        });
      }

      const adId = body.adId;
      if (typeof adId !== "string" || !USER_ID_PATTERN.test(adId)) {
        throw new HttpError(400, "O anúncio selecionado não é válido.");
      }
      if (typeof body.featured !== "boolean") {
        throw new HttpError(400, "Informe se o anúncio deve ser destacado.");
      }

      const { data: ad, error: adError } = await adminClient
        .from("ads")
        .select("id,moderation_status")
        .eq("id", adId)
        .eq("user_id", userId)
        .maybeSingle();
      if (adError) {
        console.error("Falha ao verificar anúncio para destaque:", adError);
        throw new HttpError(500, "Não foi possível verificar o anúncio selecionado.");
      }
      if (!ad) throw new HttpError(404, "O anúncio não pertence a esse usuário ou não existe.");
      if (body.featured && ad.moderation_status !== "approved") {
        throw new HttpError(409, "Só anúncios aprovados podem ser destacados.");
      }

      const result = body.featured
        ? await adminClient.from("featured_ads").upsert(
          { ad_id: adId, featured_by: userData.user.id },
          { onConflict: "ad_id" },
        )
        : await adminClient.from("featured_ads").delete().eq("ad_id", adId);
      if (result.error) {
        console.error("Falha ao atualizar destaque do anúncio:", result.error);
        throw new HttpError(500, "Não foi possível atualizar o destaque do anúncio.");
      }
      return jsonResponse({ featured: body.featured });
    }

    if (body.action === "set-account-plan") {
      const userId = body.userId;
      if (typeof userId !== "string" || !USER_ID_PATTERN.test(userId)) {
        throw new HttpError(400, "O usuário selecionado não é válido.");
      }
      if (body.plan !== "free" && body.plan !== "partner") {
        throw new HttpError(400, "Selecione um plano válido para a conta.");
      }

      const { data: currentPlan, error: currentPlanError } = await adminClient
        .from("account_plans")
        .select("plan")
        .eq("user_id", userId)
        .maybeSingle();
      if (currentPlanError) {
        console.error("Falha ao consultar o plano atual da conta:", currentPlanError);
        throw new HttpError(500, "Não foi possível consultar o plano atual da conta.");
      }

      const downgradedFromPartner = body.plan === "free" && currentPlan?.plan === "partner";
      let retainedAds: AdImageRow[] = [];
      let deletedAds: AdImageRow[] = [];
      const photosToRemove = new Set<string>();

      if (downgradedFromPartner) {
        const { data: ads, error: adsError } = await adminClient
          .from("ads")
          .select("id,created_at,image_url,image_urls")
          .eq("user_id", userId)
          .order("created_at", { ascending: false })
          .order("id", { ascending: false });
        if (adsError) {
          console.error("Falha ao localizar anúncios para o rebaixamento do plano:", adsError);
          throw new HttpError(500, "Não foi possível preparar a remoção dos anúncios excedentes.");
        }

        retainedAds = (ads || []).slice(0, 3);
        deletedAds = (ads || []).slice(3);
        const retainedPhotoPaths = new Set<string>();
        for (const ad of retainedAds) {
          for (const imageUrl of getAdImageUrls(ad)) {
            const objectPath = getOwnedAdPhotoPath(imageUrl, userId, supabaseUrl);
            if (objectPath) retainedPhotoPaths.add(objectPath);
          }
        }
        for (const ad of deletedAds) {
          for (const imageUrl of getAdImageUrls(ad)) {
            const objectPath = getOwnedAdPhotoPath(imageUrl, userId, supabaseUrl);
            if (objectPath && !retainedPhotoPaths.has(objectPath)) photosToRemove.add(objectPath);
          }
        }
      }

      const { error } = await adminClient.rpc("admin_set_account_plan", {
        target_user_id: userId,
        target_plan: body.plan,
      });
      if (error) {
        console.error("Falha ao atualizar o plano da conta:", error);
        throw new HttpError(500, "Não foi possível atualizar o plano desta conta.");
      }

      let storageCleanupWarning: string | null = null;
      if (photosToRemove.size > 0) {
        try {
          await removeAdPhotoObjects(adminClient, [...photosToRemove]);
        } catch (cleanupError) {
          console.error("Plano atualizado, mas algumas fotos dos anúncios removidos não foram apagadas:", cleanupError);
          storageCleanupWarning = "O plano foi atualizado e os anúncios excedentes foram removidos, mas algumas fotos não puderam ser apagadas.";
        }
      }

      return jsonResponse({
        updated: true,
        plan: body.plan,
        downgradedFromPartner,
        retainedAds: retainedAds.length,
        deletedAds: deletedAds.length,
        storageCleanupWarning,
      });
    }

    const userId = body.userId;
    if (typeof userId !== "string" || !USER_ID_PATTERN.test(userId)) {
      throw new HttpError(400, "O usuário selecionado não é válido.");
    }
    if (userId === userData.user.id) {
      throw new HttpError(400, "Não é permitido suspender ou excluir sua própria conta administrativa.");
    }

    if (body.action === "set-suspension") {
      if (typeof body.suspended !== "boolean") {
        throw new HttpError(400, "Informe se a conta deve ser suspensa ou reativada.");
      }
      const { error } = await adminClient.auth.admin.updateUserById(userId, {
        ban_duration: body.suspended ? "876000h" : "none",
      });
      if (error) {
        console.error("Falha ao atualizar situação do usuário:", error);
        throw new HttpError(500, "Não foi possível atualizar a conta selecionada.");
      }
      return jsonResponse({ updated: true });
    }

    if (body.action === "delete-user") {
      try {
        await deleteUserData(adminClient, userId);
      } catch (error) {
        throw new HttpError(
          500,
          error instanceof Error
            ? error.message
            : "Não foi possível concluir a exclusão da conta.",
        );
      }
      return jsonResponse({ deleted: true });
    }

    throw new HttpError(400, "A ação solicitada não é suportada.");
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof HttpError
      ? error.message
      : "Não foi possível concluir a operação administrativa.";
    console.error("Falha no painel administrativo:", error);
    return jsonResponse({ error: message }, status);
  }
});
