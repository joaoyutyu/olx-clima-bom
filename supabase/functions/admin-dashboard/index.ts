import { createClient } from "npm:@supabase/supabase-js@2";
import { deleteUserData } from "../_shared/delete-user-data.ts";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, accept, content-type",
};
const USER_PAGE_SIZE = 25;
const AUTH_PAGE_SIZE = 1000;
const MODERATION_PAGE_SIZE = 50;
const REPORT_PAGE_SIZE = 50;
const USER_ID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const AD_PHOTO_BUCKET = "ad-photos";
const PENDING_PHOTO_BUCKET = "moderation-pending-photos";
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
  return objectPath.startsWith(`${userId}/`) && !objectPath.split("/").includes("..")
    ? objectPath
    : null;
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
  const users: {
    id: string;
    created_at: string;
    email?: string | null;
    last_sign_in_at?: string | null;
    banned_until?: string | null;
    user_metadata?: Record<string, unknown>;
  }[] = [];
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
  const [users, adsCountResult, pendingCountResult, recentAdsResult, businessStatsResult] = await Promise.all([
    listAllUsers(adminClient),
    adminClient.from("ads").select("id", { count: "exact", head: true }),
    adminClient.from("ads").select("id", { count: "exact", head: true })
      .eq("moderation_status", "pending"),
    adminClient.from("ads")
      .select("id,title,created_at,moderation_status")
      .order("created_at", { ascending: false })
      .limit(5),
    adminClient.rpc("admin_business_stats"),
  ]);
  if (adsCountResult.error || pendingCountResult.error || recentAdsResult.error || businessStatsResult.error) {
    console.error("Falha ao carregar estatísticas de anúncios:", {
      ads: adsCountResult.error,
      pending: pendingCountResult.error,
      recent: recentAdsResult.error,
      business: businessStatsResult.error,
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
    business: businessStatsResult.data,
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

function calculateCpuUsage(
  currentCounters: { cpu: string; mode: string; seconds: number }[],
  previousCounters: unknown,
) {
  if (!Array.isArray(previousCounters) || previousCounters.length === 0) return null;
  const previous = new Map<string, number>();
  for (const sample of previousCounters) {
    if (
      sample && typeof sample.cpu === "string" && typeof sample.mode === "string" &&
      typeof sample.seconds === "number" && Number.isFinite(sample.seconds)
    ) {
      previous.set(`${sample.cpu}:${sample.mode}`, sample.seconds);
    }
  }

  let totalDelta = 0;
  let idleDelta = 0;
  for (const sample of currentCounters) {
    const previousValue = previous.get(`${sample.cpu}:${sample.mode}`);
    if (typeof previousValue !== "number" || sample.seconds < previousValue) continue;
    const delta = sample.seconds - previousValue;
    totalDelta += delta;
    if (sample.mode === "idle" || sample.mode === "iowait") idleDelta += delta;
  }
  return totalDelta > 0
    ? Math.max(0, Math.min(100, ((totalDelta - idleDelta) / totalDelta) * 100))
    : null;
}

async function getSystemMetrics(
  adminClient: ReturnType<typeof createClient>,
  supabaseUrl: string,
  serviceRoleKey: string,
) {
  const [metricsResponse, runtimeStatsResult, previousSnapshotResult] = await Promise.all([
    fetch(`${supabaseUrl}/customer/v1/privileged/metrics`, {
      headers: {
        Accept: "text/plain",
        Authorization: `Basic ${btoa(`service_role:${serviceRoleKey}`)}`,
      },
    }),
    adminClient.rpc("admin_runtime_stats"),
    adminClient.from("admin_runtime_snapshots")
      .select("sampled_at,cpu_counters")
      .order("sampled_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);
  if (!metricsResponse.ok) {
    console.error("A API de métricas do Supabase respondeu com erro:", metricsResponse.status);
    throw new HttpError(503, "As métricas de infraestrutura do Supabase não estão disponíveis.");
  }
  if (runtimeStatsResult.error || !runtimeStatsResult.data) {
    console.error("Falha ao consultar o tamanho do banco e do Storage:", runtimeStatsResult.error);
    throw new HttpError(500, "Não foi possível carregar o tamanho do banco e do Storage.");
  }
  if (previousSnapshotResult.error) {
    console.error("Falha ao carregar a amostra anterior de recursos:", previousSnapshotResult.error);
    throw new HttpError(500, "Não foi possível carregar o histórico dos recursos.");
  }

  const exposition = await metricsResponse.text();
  const cpuCounters = getMetricSamples(exposition, "node_cpu_seconds_total")
    .filter((sample) => !sample.labels.service_type || sample.labels.service_type === "db")
    .map((sample) => ({
      cpu: sample.labels.cpu || "",
      mode: sample.labels.mode || "",
      seconds: sample.value,
    }));
  const cpuPercent = calculateCpuUsage(cpuCounters, previousSnapshotResult.data?.cpu_counters);
  const stats = runtimeStatsResult.data as Record<string, unknown>;
  const numericStat = (value: unknown) => {
    const number = typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : Number.NaN;
    return Number.isFinite(number) && number >= 0 ? number : null;
  };

  const memory = {
    totalBytes: getDatabaseMetric(exposition, "node_memory_MemTotal_bytes"),
    availableBytes: getDatabaseMetric(exposition, "node_memory_MemAvailable_bytes"),
  };
  const disk = {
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
  };
  const metrics = {
    cpuCounters,
    cpuPercent,
    memory,
    disk,
    databaseBytes: numericStat(stats.databaseBytes),
    storageBytes: numericStat(stats.storageBytes),
    storageObjects: numericStat(stats.storageObjects),
    activeConnections: numericStat(stats.activeConnections),
    maxConnections: numericStat(stats.maxConnections),
  };
  const now = new Date();
  const sampledAt = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    now.getUTCHours(),
  )).toISOString();
  const { error: snapshotError } = await adminClient
    .from("admin_runtime_snapshots")
    .upsert({
      sampled_at: sampledAt,
      cpu_counters: cpuCounters,
      cpu_percent: cpuPercent,
      memory_total_bytes: memory.totalBytes,
      memory_available_bytes: memory.availableBytes,
      disk_total_bytes: disk.totalBytes,
      disk_available_bytes: disk.availableBytes,
      database_bytes: metrics.databaseBytes,
      storage_bytes: metrics.storageBytes,
      active_connections: metrics.activeConnections,
    }, { onConflict: "sampled_at" });
  if (snapshotError) {
    console.error("Falha ao registrar a amostra de recursos:", snapshotError);
    throw new HttpError(500, "Não foi possível guardar o histórico dos recursos.");
  }

  const previousSampleDay = previousSnapshotResult.data?.sampled_at?.slice(0, 10);
  if (previousSampleDay !== now.toISOString().slice(0, 10)) {
    const retentionCutoff = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000).toISOString();
    const { error: retentionError } = await adminClient
      .from("admin_runtime_snapshots")
      .delete()
      .lt("sampled_at", retentionCutoff);
    if (retentionError) {
      console.error("Falha ao limitar o histórico de recursos a 90 dias:", retentionError);
      throw new HttpError(500, "Não foi possível atualizar a retenção do histórico.");
    }
  }

  return { timestamp: now.toISOString(), ...metrics };
}

async function getMarketplaceAnalytics(
  adminClient: ReturnType<typeof createClient>,
  days: number,
) {
  const { data, error } = await adminClient.rpc("admin_marketplace_analytics", {
    period_days: days,
  });
  if (error || !data) {
    console.error("Falha ao carregar os indicadores do marketplace:", error);
    throw new HttpError(500, "Não foi possível carregar as métricas do marketplace.");
  }

  const numericOrNull = (value: unknown) => {
    if (value === null || value === undefined) return null;
    const number = typeof value === "number" ? value : Number(value);
    return Number.isFinite(number) ? number : null;
  };
  const snapshots = Array.isArray(data.runtimeSamples) ? data.runtimeSamples : [];
  const runtimeSamples = snapshots.map((sample) => {
    const memoryTotal = numericOrNull(sample.memoryTotalBytes);
    const memoryAvailable = numericOrNull(sample.memoryAvailableBytes);
    return {
      sampledAt: sample.sampledAt,
      cpuPercent: numericOrNull(sample.cpuPercent),
      memoryPercent: memoryTotal !== null && memoryTotal > 0 && memoryAvailable !== null
        ? ((memoryTotal - memoryAvailable) / memoryTotal) * 100
        : null,
      databaseBytes: numericOrNull(sample.databaseBytes),
      storageBytes: numericOrNull(sample.storageBytes),
    };
  });

  return {
    ...data,
    runtimeSamples,
    timestamp: new Date().toISOString(),
    monthlyActiveUsers: null,
    monthlyActiveUsersReason: "A API de métricas conectada não disponibiliza o MAU faturável.",
    egress: {
      uncachedBytes: null,
      cachedBytes: null,
      imageBytes: null,
      reason: "A API de métricas conectada não disponibiliza o consumo de egress faturável.",
    },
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

    if (body.action === "marketplace-analytics") {
      const days = body.days === undefined ? 7 : body.days;
      if (typeof days !== "number" || ![7, 30, 90].includes(days)) {
        throw new HttpError(400, "Selecione um período de 7, 30 ou 90 dias.");
      }
      return jsonResponse(await getMarketplaceAnalytics(adminClient, days));
    }

    if (body.action === "overview") {
      return jsonResponse(await getOverview(adminClient));
    }

    if (body.action === "list-users") {
      const page = body.page === undefined ? 1 : body.page;
      if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 || page > 100000) {
        throw new HttpError(400, "A página solicitada não é válida.");
      }
      const search = typeof body.search === "string" ? body.search.trim().slice(0, 120).toLocaleLowerCase() : "";
      const planFilter = body.planFilter === "partner" || body.planFilter === "featured" || body.planFilter === "free"
        ? body.planFilter
        : "all";
      const accountFilter = body.accountFilter === "suspended" || body.accountFilter === "active"
        ? body.accountFilter
        : "all";
      const allUsers = await listAllUsers(adminClient);
      const accountPlanRows: { user_id: string; plan: string; partner_expires_at: string | null }[] = [];
      for (let offset = 0; ; offset += AUTH_PAGE_SIZE) {
        const { data: plans, error: plansError } = await adminClient
          .from("account_plans")
          .select("user_id,plan,partner_expires_at")
          .range(offset, offset + AUTH_PAGE_SIZE - 1);
        if (plansError) {
          console.error("Falha ao carregar planos das contas:", plansError);
          throw new HttpError(500, "Não foi possível carregar os planos dos usuários.");
        }
        accountPlanRows.push(...(plans || []));
        if (!plans || plans.length < AUTH_PAGE_SIZE) break;
      }
      const accountPlans = new Map(accountPlanRows.map((row) => [row.user_id, row]));
      const sellerSearchUserIds = new Set<string>();
      if (search) {
        const escapedSearch = search.replace(/[\\%_]/g, "\\$&");
        for (let offset = 0; ; offset += AUTH_PAGE_SIZE) {
          const { data: matchingAds, error: matchingAdsError } = await adminClient
            .from("ads")
            .select("user_id")
            .ilike("seller", `%${escapedSearch}%`)
            .range(offset, offset + AUTH_PAGE_SIZE - 1);
          if (matchingAdsError) {
            console.error("Falha ao pesquisar nomes de vendedores:", matchingAdsError);
            throw new HttpError(500, "Não foi possível pesquisar os usuários.");
          }
          for (const ad of matchingAds || []) {
            if (ad.user_id) sellerSearchUserIds.add(ad.user_id);
          }
          if (!matchingAds || matchingAds.length < AUTH_PAGE_SIZE) break;
        }
      }
      const filteredUsers = allUsers.filter((user) => {
        const metadata = user.user_metadata;
        const metadataName = typeof metadata?.full_name === "string"
          ? metadata.full_name.trim()
          : typeof metadata?.name === "string"
            ? metadata.name.trim()
            : "";
        const matchesSearch = !search ||
          (user.email || "").toLocaleLowerCase().includes(search) ||
          metadataName.toLocaleLowerCase().includes(search) ||
          sellerSearchUserIds.has(user.id);
        const storedPlan = accountPlans.get(user.id)?.plan;
        const plan = storedPlan === "partner" || storedPlan === "featured" ? storedPlan : "free";
        const suspended = Boolean(user.banned_until && new Date(user.banned_until).getTime() > Date.now());
        return matchesSearch &&
          (planFilter === "all" || plan === planFilter) &&
          (accountFilter === "all" || suspended === (accountFilter === "suspended"));
      });
      const pageUsers = filteredUsers.slice((page - 1) * USER_PAGE_SIZE, page * USER_PAGE_SIZE);
      const sellerNames = new Map<string, string>();
      if (pageUsers.length > 0) {
        const { data: ads, error: adsError } = await adminClient
          .from("ads")
          .select("user_id,seller")
          .in("user_id", pageUsers.map((user) => user.id))
          .order("created_at", { ascending: false });
        if (adsError) {
          console.error("Falha ao carregar nomes dos vendedores:", adsError);
          throw new HttpError(500, "Não foi possível carregar os nomes dos usuários.");
        }
        for (const ad of ads || []) {
          if (ad.user_id && ad.seller?.trim() && !sellerNames.has(ad.user_id)) {
            sellerNames.set(ad.user_id, ad.seller.trim());
          }
        }
      }
      return jsonResponse({
        users: pageUsers.map((user) => {
          const metadata = user.user_metadata;
          const accountPlan = accountPlans.get(user.id);
          const plan = accountPlan?.plan === "partner" || accountPlan?.plan === "featured"
            ? accountPlan.plan
            : "free";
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
            plan,
            partnerExpiresAt: accountPlan?.partner_expires_at || null,
          };
        }),
        page,
        total: filteredUsers.length,
        hasNext: page * USER_PAGE_SIZE < filteredUsers.length,
      });
    }

    if (body.action === "list-moderation") {
      const page = body.page === undefined ? 1 : body.page;
      if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 || page > 100000) {
        throw new HttpError(400, "A página de moderação solicitada não é válida.");
      }
      const status = body.status === "pending" || body.status === "approved" || body.status === "blocked"
        ? body.status
        : "all";
      let adsQuery = adminClient
        .from("ads")
        .select("id,user_id,title,category,location,created_at,moderation_status,moderation_reason,image_url,image_urls", { count: "exact" })
        .order("created_at", { ascending: false });
      if (status !== "all") adsQuery = adsQuery.eq("moderation_status", status);
      const { data: ads, error: adsError, count } = await adsQuery
        .range((page - 1) * MODERATION_PAGE_SIZE, page * MODERATION_PAGE_SIZE - 1);
      if (adsError) {
        console.error("Falha ao carregar fila de moderação:", adsError);
        throw new HttpError(500, "Não foi possível carregar os anúncios para moderação.");
      }
      const adsOnPage = ads || [];
      const adIds = adsOnPage.map((ad) => ad.id);
      const pendingPhotoPathsByAd = new Map<string, string[]>();
      if (adIds.length) {
        const { data: retryJobs, error: retryJobsError } = await adminClient
          .from("moderation_retry_queue")
          .select("ad_id,pending_photo_paths")
          .in("ad_id", adIds);
        if (retryJobsError) {
          console.error("Falha ao carregar fotos pendentes para moderação:", retryJobsError);
          throw new HttpError(500, "Não foi possível carregar as fotos dos anúncios para moderação.");
        }

        const adsById = new Map(adsOnPage.map((ad) => [ad.id, ad]));
        for (const retryJob of retryJobs || []) {
          const ad = adsById.get(retryJob.ad_id);
          const paths = Array.isArray(retryJob.pending_photo_paths)
            ? [...new Set(retryJob.pending_photo_paths)]
            : [];
          if (!ad?.user_id || paths.some((path: unknown) =>
            typeof path !== "string" ||
            !path.startsWith(`${ad.user_id}/`) ||
            path.split("/").includes("..")
          )) {
            console.error("A fila de moderação contém caminhos de fotos inválidos.", retryJob.ad_id);
            throw new HttpError(500, "Não foi possível validar as fotos pendentes dos anúncios.");
          }
          pendingPhotoPathsByAd.set(retryJob.ad_id, paths);
        }
      }

      const allPendingPhotoPaths = [...new Set(
        [...pendingPhotoPathsByAd.values()].flat(),
      )];
      const signedUrlsByPath = new Map<string, string>();
      if (allPendingPhotoPaths.length) {
        const { data: signedPhotos, error: signedPhotosError } = await adminClient.storage
          .from(PENDING_PHOTO_BUCKET)
          .createSignedUrls(allPendingPhotoPaths, 900);
        if (signedPhotosError) {
          console.error("Falha ao criar links temporários para fotos da moderação:", signedPhotosError);
          throw new HttpError(500, "Não foi possível abrir as fotos pendentes dos anúncios.");
        }
        for (const photo of signedPhotos || []) {
          if (photo.error || !photo.path || !photo.signedUrl) {
            console.error("Falha ao assinar uma foto pendente:", photo.error);
            throw new HttpError(500, "Não foi possível abrir uma das fotos pendentes dos anúncios.");
          }
          signedUrlsByPath.set(photo.path, photo.signedUrl);
        }
        if (signedUrlsByPath.size !== allPendingPhotoPaths.length) {
          console.error("Nem todas as fotos pendentes receberam um link temporário.");
          throw new HttpError(500, "Não foi possível abrir todas as fotos pendentes dos anúncios.");
        }
      }

      return jsonResponse({
        ads: adsOnPage.map((ad) => ({
          id: ad.id,
          userId: ad.user_id,
          title: ad.title,
          category: ad.category,
          location: ad.location,
          createdAt: ad.created_at,
          status: ad.moderation_status,
          reason: ad.moderation_reason,
          imageUrls: [
            ...getAdImageUrls(ad),
            ...(pendingPhotoPathsByAd.get(ad.id) || [])
              .map((path) => signedUrlsByPath.get(path))
              .filter((url): url is string => Boolean(url)),
          ],
        })),
        page,
        total: count || 0,
        hasNext: page * MODERATION_PAGE_SIZE < (count || 0),
      });
    }

    if (body.action === "set-moderation") {
      const adId = body.adId;
      if (typeof adId !== "string" || !USER_ID_PATTERN.test(adId)) {
        throw new HttpError(400, "O anúncio selecionado não é válido.");
      }
      if (body.status !== "approved" && body.status !== "blocked") {
        throw new HttpError(400, "Selecione aprovação ou reprovação.");
      }
      const reason = body.status === "blocked"
        ? typeof body.reason === "string" && body.reason.trim()
          ? body.reason.trim().slice(0, 240)
          : "Reprovado manualmente pela administração."
        : null;
      const { data: ad, error: updateError } = await adminClient
        .from("ads")
        .update({
          moderation_status: body.status,
          moderation_reason: reason,
          moderated_at: new Date().toISOString(),
          moderation_job_id: null,
        })
        .eq("id", adId)
        .select("id,user_id")
        .maybeSingle();
      if (updateError) {
        console.error("Falha ao atualizar status da moderação:", updateError);
        throw new HttpError(500, "Não foi possível atualizar o status do anúncio.");
      }
      if (!ad) throw new HttpError(404, "O anúncio não existe mais.");
      if (body.status === "blocked") {
        const { error: holdError } = await adminClient
          .from("moderation_retry_queue")
          .update({
            review_hold: true,
            lease_until: null,
            updated_at: new Date().toISOString(),
          })
          .eq("ad_id", ad.id);
        if (holdError) {
          console.error("O anúncio foi reprovado, mas não foi possível pausar a nova tentativa automática:", holdError);
          throw new HttpError(500, "O anúncio foi reprovado, mas não foi possível pausar a fila automática.");
        }
      }
      const { error: logError } = await adminClient.from("moderation_logs").insert({
        user_id: ad.user_id,
        ad_id: ad.id,
        decision: body.status,
        reason: reason || "Aprovado manualmente pela administração.",
      });
      if (logError) {
        console.error("O status foi alterado, mas não foi possível registrar a ação de moderação:", logError);
        throw new HttpError(500, "O status foi alterado, mas o histórico da moderação não foi salvo.");
      }
      return jsonResponse({ updated: true, status: body.status });
    }

    if (body.action === "reprocess-ad") {
      const adId = body.adId;
      if (typeof adId !== "string" || !USER_ID_PATTERN.test(adId)) {
        throw new HttpError(400, "O anúncio selecionado não é válido.");
      }
      const { data: ad, error: adError } = await adminClient
        .from("ads")
        .select("id,user_id,image_url,image_urls,moderation_job_id,moderation_status,moderation_reason,moderated_at")
        .eq("id", adId)
        .maybeSingle();
      if (adError) {
        console.error("Falha ao consultar anúncio para reprocessamento:", adError);
        throw new HttpError(500, "Não foi possível preparar a nova tentativa de moderação.");
      }
      if (!ad || !ad.user_id) throw new HttpError(404, "O anúncio não existe mais ou não tem anunciante.");
      const photoPaths = getAdImageUrls(ad).map((url) => getOwnedAdPhotoPath(url, ad.user_id, supabaseUrl));
      if (photoPaths.some((path) => !path)) {
        throw new HttpError(409, "Não foi possível reenfileirar fotos que não pertencem ao anunciante.");
      }
      const { data: existingRetry, error: existingRetryError } = await adminClient
        .from("moderation_retry_queue")
        .select("pending_photo_paths")
        .eq("ad_id", ad.id)
        .maybeSingle();
      if (existingRetryError) {
        console.error("Falha ao carregar fotos temporárias para reprocessamento:", existingRetryError);
        throw new HttpError(500, "Não foi possível preparar as fotos para nova tentativa.");
      }
      const jobId = crypto.randomUUID();
      const queuedAt = new Date().toISOString();
      const { error: updateError } = await adminClient
        .from("ads")
        .update({
          moderation_status: "pending",
          moderation_reason: null,
          moderated_at: null,
          moderation_job_id: jobId,
        })
        .eq("id", ad.id);
      if (updateError) {
        console.error("Falha ao marcar anúncio para reprocessamento:", updateError);
        throw new HttpError(500, "Não foi possível marcar o anúncio para nova tentativa.");
      }
      const { error: queueError } = await adminClient.from("moderation_retry_queue").upsert({
        ad_id: ad.id,
        job_id: jobId,
        photo_paths: photoPaths,
        pending_photo_paths: existingRetry?.pending_photo_paths || [],
        attempt_count: 0,
        moderated_photo_count: 0,
        review_hold: false,
        next_attempt_at: queuedAt,
        lease_until: null,
        updated_at: queuedAt,
      }, { onConflict: "ad_id" });
      if (queueError) {
        const { error: restoreError } = await adminClient
          .from("ads")
          .update({
            moderation_status: ad.moderation_status,
            moderation_reason: ad.moderation_reason,
            moderated_at: ad.moderated_at,
            moderation_job_id: ad.moderation_job_id,
          })
          .eq("id", ad.id)
          .eq("moderation_job_id", jobId);
        console.error("Falha ao adicionar anúncio à fila de moderação:", queueError);
        if (restoreError) console.error("Falha ao restaurar status após erro na fila:", restoreError);
        throw new HttpError(500, "Não foi possível adicionar o anúncio à fila de nova tentativa.");
      }
      return jsonResponse({ queued: true, jobId });
    }

    if (body.action === "delete-ad") {
      const adId = body.adId;
      if (typeof adId !== "string" || !USER_ID_PATTERN.test(adId)) {
        throw new HttpError(400, "O anúncio selecionado não é válido.");
      }
      const { data: ad, error: adError } = await adminClient
        .from("ads")
        .select("id,user_id,image_url,image_urls")
        .eq("id", adId)
        .maybeSingle();
      if (adError) {
        console.error("Falha ao carregar anúncio para exclusão:", adError);
        throw new HttpError(500, "Não foi possível carregar o anúncio selecionado.");
      }
      if (!ad) throw new HttpError(404, "O anúncio não existe mais.");
      const { data: retryJob, error: retryJobError } = await adminClient
        .from("moderation_retry_queue")
        .select("pending_photo_paths")
        .eq("ad_id", ad.id)
        .maybeSingle();
      if (retryJobError) {
        console.error("Falha ao localizar fotos temporárias para exclusão:", retryJobError);
        throw new HttpError(500, "Não foi possível carregar as fotos temporárias do anúncio.");
      }
      const pendingPhotoPaths = retryJob?.pending_photo_paths || [];
      if (pendingPhotoPaths.some((path: unknown) =>
        typeof path !== "string" ||
        !ad.user_id ||
        !path.startsWith(`${ad.user_id}/`) ||
        path.split("/").includes("..")
      )) {
        throw new HttpError(409, "Não foi possível validar as fotos temporárias do anúncio.");
      }
      const paths = ad.user_id
        ? getAdImageUrls(ad).map((url) => getOwnedAdPhotoPath(url, ad.user_id, supabaseUrl)).filter((path): path is string => Boolean(path))
        : [];
      try {
        if (paths.length) await removeAdPhotoObjects(adminClient, paths);
        if (pendingPhotoPaths.length) {
          const { error: pendingPhotoError } = await adminClient.storage
            .from(PENDING_PHOTO_BUCKET)
            .remove(pendingPhotoPaths);
          if (pendingPhotoError) throw pendingPhotoError;
        }
      } catch (cleanupError) {
        console.error("Falha ao remover fotos do anúncio:", cleanupError);
        throw new HttpError(500, "Não foi possível remover as fotos do anúncio.");
      }
      const { error: deleteError } = await adminClient.from("ads").delete().eq("id", ad.id);
      if (deleteError) {
        console.error("Falha ao excluir anúncio:", deleteError);
        throw new HttpError(500, "Não foi possível excluir o anúncio.");
      }
      return jsonResponse({ deleted: true });
    }

    if (body.action === "list-reports") {
      const page = body.page === undefined ? 1 : body.page;
      if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 || page > 100000) {
        throw new HttpError(400, "A página de denúncias solicitada não é válida.");
      }
      const { data: reports, error: reportsError, count } = await adminClient
        .from("ad_reports")
        .select("id,ad_id,ad_title,reporter_id,reported_user_id,reason,status,created_at", { count: "exact" })
        .eq("status", "open")
        .order("created_at", { ascending: false })
        .range((page - 1) * REPORT_PAGE_SIZE, page * REPORT_PAGE_SIZE - 1);
      if (reportsError) {
        console.error("Falha ao carregar denúncias:", reportsError);
        throw new HttpError(500, "Não foi possível carregar as denúncias.");
      }
      return jsonResponse({
        reports: (reports || []).map((report) => ({
          id: report.id,
          adId: report.ad_id,
          title: report.ad_title,
          reporterId: report.reporter_id,
          reportedUserId: report.reported_user_id,
          reason: report.reason,
          createdAt: report.created_at,
        })),
        page,
        total: count || 0,
        hasNext: page * REPORT_PAGE_SIZE < (count || 0),
      });
    }

    if (body.action === "list-site-errors") {
      const page = body.page === undefined ? 1 : body.page;
      if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 || page > 100000) {
        throw new HttpError(400, "A página de logs solicitada não é válida.");
      }
      const pageSize = 50;
      const retentionCutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
      const { data: logs, error: logsError, count } = await adminClient
        .from("site_error_logs")
        .select("id,created_at,category,message,source,line_number,column_number", { count: "exact" })
        .gte("created_at", retentionCutoff)
        .order("created_at", { ascending: false })
        .range((page - 1) * pageSize, page * pageSize - 1);
      if (logsError) {
        console.error("Falha ao carregar logs de erros do site:", logsError);
        throw new HttpError(500, "Não foi possível carregar os logs de erros.");
      }
      return jsonResponse({
        errors: (logs || []).map((log) => ({
          id: log.id,
          createdAt: log.created_at,
          category: log.category,
          message: log.message,
          source: log.source,
          lineNumber: log.line_number,
          columnNumber: log.column_number,
        })),
        page,
        total: count || 0,
        hasNext: page * pageSize < (count || 0),
      });
    }

    if (body.action === "clear-site-errors") {
      const { count, error: deleteError } = await adminClient
        .from("site_error_logs")
        .delete({ count: "exact" })
        .not("id", "is", null);
      if (deleteError) {
        console.error("Falha ao limpar logs de erros do site:", deleteError);
        throw new HttpError(500, "Não foi possível limpar os logs de erros.");
      }
      return jsonResponse({ cleared: true, deletedCount: count || 0 });
    }

    if (body.action === "resolve-report") {
      const reportId = body.reportId;
      if (typeof reportId !== "string" || !USER_ID_PATTERN.test(reportId)) {
        throw new HttpError(400, "A denúncia selecionada não é válida.");
      }
      if (body.resolution !== "ignore" && body.resolution !== "delete" && body.resolution !== "suspend") {
        throw new HttpError(400, "Selecione uma ação válida para a denúncia.");
      }
      const { data: report, error: reportError } = await adminClient
        .from("ad_reports")
        .select("id,ad_id,reported_user_id,status")
        .eq("id", reportId)
        .eq("status", "open")
        .maybeSingle();
      if (reportError) {
        console.error("Falha ao consultar denúncia:", reportError);
        throw new HttpError(500, "Não foi possível consultar a denúncia selecionada.");
      }
      if (!report) throw new HttpError(404, "A denúncia já foi resolvida ou não existe.");

      let nextStatus: string;
      if (body.resolution === "ignore") {
        nextStatus = "dismissed";
      } else if (body.resolution === "suspend") {
        if (!report.reported_user_id) throw new HttpError(409, "Não foi possível identificar o anunciante.");
        if (report.reported_user_id === userData.user.id) {
          throw new HttpError(400, "Não é permitido suspender sua própria conta administrativa.");
        }
        const { error: suspensionError } = await adminClient.auth.admin.updateUserById(report.reported_user_id, {
          ban_duration: "876000h",
        });
        if (suspensionError) {
          console.error("Falha ao suspender anunciante denunciado:", suspensionError);
          throw new HttpError(500, "Não foi possível suspender o anunciante.");
        }
        nextStatus = "user_suspended";
      } else {
        if (!report.ad_id) throw new HttpError(409, "O anúncio já não está disponível para exclusão.");
        const { data: ad, error: adError } = await adminClient
          .from("ads")
          .select("id,user_id,image_url,image_urls")
          .eq("id", report.ad_id)
          .maybeSingle();
        if (adError) {
          console.error("Falha ao carregar anúncio denunciado:", adError);
          throw new HttpError(500, "Não foi possível carregar o anúncio denunciado.");
        }
        if (ad) {
          const paths = ad.user_id
            ? getAdImageUrls(ad).map((url) => getOwnedAdPhotoPath(url, ad.user_id, supabaseUrl)).filter((path): path is string => Boolean(path))
            : [];
          try {
            if (paths.length) await removeAdPhotoObjects(adminClient, paths);
          } catch (cleanupError) {
            console.error("Falha ao remover fotos do anúncio denunciado:", cleanupError);
            throw new HttpError(500, "Não foi possível remover as fotos do anúncio denunciado.");
          }
          const { error: deleteError } = await adminClient.from("ads").delete().eq("id", ad.id);
          if (deleteError) {
            console.error("Falha ao excluir anúncio denunciado:", deleteError);
            throw new HttpError(500, "Não foi possível excluir o anúncio denunciado.");
          }
        }
        nextStatus = "ad_deleted";
      }

      const { error: resolveError } = await adminClient
        .from("ad_reports")
        .update({ status: nextStatus, reviewed_at: new Date().toISOString(), reviewed_by: userData.user.id })
        .eq("id", report.id)
        .eq("status", "open");
      if (resolveError) {
        console.error("A ação da denúncia ocorreu, mas não foi possível registrar a resolução:", resolveError);
        throw new HttpError(500, "A ação foi executada, mas a denúncia não foi atualizada.");
      }
      return jsonResponse({ resolved: true, status: nextStatus });
    }

    if (body.action === "business-dashboard") {
      const { data, error } = await adminClient.rpc("admin_business_stats");
      if (error || !data) {
        console.error("Falha ao carregar indicadores comerciais:", error);
        throw new HttpError(500, "Não foi possível carregar os indicadores comerciais.");
      }
      return jsonResponse({ business: data });
    }

    if (body.action === "grant-boost") {
      const adId = body.adId;
      if (typeof adId !== "string" || !USER_ID_PATTERN.test(adId)) {
        throw new HttpError(400, "O anúncio selecionado não é válido.");
      }
      if (typeof body.durationDays !== "number" || !Number.isInteger(body.durationDays) ||
        body.durationDays < 1 || body.durationDays > 3) {
        throw new HttpError(400, "A turbinada extra deve durar de 1 a 3 dias.");
      }
      const { data: ad, error: adError } = await adminClient
        .from("ads")
        .select("id,user_id,moderation_status")
        .eq("id", adId)
        .maybeSingle();
      if (adError) {
        console.error("Falha ao consultar anúncio para turbinada extra:", adError);
        throw new HttpError(500, "Não foi possível consultar o anúncio selecionado.");
      }
      if (!ad || !ad.user_id) throw new HttpError(404, "O anúncio não existe mais.");
      if (ad.moderation_status !== "approved") throw new HttpError(409, "Só anúncios aprovados podem receber turbinada.");
      const { data: activeBoost, error: activeBoostError } = await adminClient
        .from("ad_boosts")
        .select("id")
        .eq("ad_id", adId)
        .gt("expires_at", new Date().toISOString())
        .limit(1)
        .maybeSingle();
      if (activeBoostError) {
        console.error("Falha ao verificar turbinada ativa:", activeBoostError);
        throw new HttpError(500, "Não foi possível verificar se o anúncio já está turbinado.");
      }
      if (activeBoost) throw new HttpError(409, "Este anúncio já tem uma turbinada ativa.");
      const startedAt = new Date();
      const expiresAt = new Date(startedAt.getTime() + body.durationDays * 86400000);
      const { error: boostError } = await adminClient.from("ad_boosts").insert({
        user_id: ad.user_id,
        ad_id: adId,
        duration_days: body.durationDays,
        started_at: startedAt.toISOString(),
        expires_at: expiresAt.toISOString(),
        is_manual_bonus: true,
      });
      if (boostError) {
        console.error("Falha ao conceder turbinada extra:", boostError);
        throw new HttpError(500, "Não foi possível conceder a turbinada extra.");
      }
      return jsonResponse({ granted: true, expiresAt: expiresAt.toISOString() });
    }

    if (body.action === "get-global-banner") {
      const { data, error } = await adminClient
        .from("store_settings")
        .select("value")
        .eq("key", "global_banner")
        .maybeSingle();
      if (error) {
        console.error("Falha ao carregar banner global:", error);
        throw new HttpError(500, "Não foi possível carregar o banner global.");
      }
      return jsonResponse({ banner: data?.value || null });
    }

    if (body.action === "set-global-banner") {
      const banner = body.banner;
      if (!banner || typeof banner !== "object" || Array.isArray(banner)) {
        throw new HttpError(400, "Informe os dados do banner global.");
      }
      const config = banner as Record<string, unknown>;
      if (
        typeof config.enabled !== "boolean" ||
        typeof config.title !== "string" || !config.title.trim() || config.title.length > 120 ||
        typeof config.subtitle !== "string" || config.subtitle.length > 240 ||
        typeof config.buttonLabel !== "string" || !config.buttonLabel.trim() || config.buttonLabel.length > 60 ||
        typeof config.buttonUrl !== "string" || config.buttonUrl.length > 500 ||
        typeof config.noticeEnabled !== "boolean" ||
        typeof config.noticeText !== "string" || config.noticeText.length > 500
      ) {
        throw new HttpError(400, "Os dados do banner contêm valores inválidos ou muito longos.");
      }
      const buttonUrl = config.buttonUrl.trim();
      const safeHash = /^#[a-zA-Z0-9_-]+$/.test(buttonUrl);
      const safeRelative = buttonUrl.startsWith("/") && !buttonUrl.startsWith("//");
      let safeExternal = false;
      try {
        const parsed = new URL(buttonUrl);
        safeExternal = (parsed.protocol === "https:" || parsed.protocol === "http:") &&
          !parsed.username && !parsed.password;
      } catch {
        safeExternal = false;
      }
      if (buttonUrl && !safeHash && !safeRelative && !safeExternal) {
        throw new HttpError(400, "O link do botão deve ser uma URL http(s) válida ou um link interno.");
      }
      const value = {
        enabled: config.enabled,
        title: config.title.trim(),
        subtitle: config.subtitle.trim(),
        buttonLabel: config.buttonLabel.trim(),
        buttonUrl,
        noticeEnabled: config.noticeEnabled,
        noticeText: config.noticeText.trim(),
      };
      const { error: saveError } = await adminClient.from("store_settings").upsert({
        key: "global_banner",
        value,
        updated_at: new Date().toISOString(),
      }, { onConflict: "key" });
      if (saveError) {
        console.error("Falha ao salvar banner global:", saveError);
        throw new HttpError(500, "Não foi possível salvar o banner global.");
      }
      return jsonResponse({ saved: true, banner: value });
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
      if (body.plan !== "free" && body.plan !== "partner" && body.plan !== "featured") {
        throw new HttpError(400, "Selecione um plano válido para a conta.");
      }
      let expiresAt: string | null = null;
      if (typeof body.expiresAt === "string" && body.expiresAt !== "" && /^\d{4}-\d{2}-\d{2}$/.test(body.expiresAt)) {
        const dateOnly = new Date(`${body.expiresAt}T00:00:00.000Z`);
        const parsedDate = new Date(`${body.expiresAt}T23:59:59.999-03:00`);
        if (
          Number.isFinite(dateOnly.getTime()) &&
          dateOnly.toISOString().slice(0, 10) === body.expiresAt &&
          Number.isFinite(parsedDate.getTime())
        ) {
          expiresAt = parsedDate.toISOString();
        }
      }
      if (body.plan !== "free" && body.expiresAt && !expiresAt) {
        throw new HttpError(400, "Informe uma data de validade no formato AAAA-MM-DD.");
      }
      if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) {
        throw new HttpError(400, "A validade do plano precisa estar no futuro.");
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

      const downgradedFromPaidPlan = body.plan === "free" &&
        (currentPlan?.plan === "partner" || currentPlan?.plan === "featured");
      let retainedAds: AdImageRow[] = [];
      let deletedAds: AdImageRow[] = [];
      const photosToRemove = new Set<string>();

      if (downgradedFromPaidPlan) {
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

      const { error } = await adminClient.rpc("admin_set_account_plan_with_expiry", {
        target_user_id: userId,
        target_plan: body.plan,
        target_expires_at: body.plan !== "free" ? expiresAt : null,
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
        partnerExpiresAt: body.plan !== "free" ? expiresAt : null,
        downgradedFromPaidPlan,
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
