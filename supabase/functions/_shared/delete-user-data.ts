import { createClient } from "npm:@supabase/supabase-js@2";

const STORAGE_BUCKETS = ["ad-photos", "profile-photos", "moderation-pending-photos"];
const STORAGE_PAGE_SIZE = 100;
const STORAGE_DELETE_BATCH_SIZE = 100;
const ROW_PAGE_SIZE = 1000;

async function listUserStorageObjects(
  adminClient: ReturnType<typeof createClient>,
  bucket: string,
  userId: string,
) {
  const objectPaths = new Set<string>();

  async function collectFolder(folder: string, depth: number): Promise<void> {
    if (depth > 10) {
      throw new Error("A estrutura das fotos da conta é inválida.");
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
        throw new Error("Não foi possível localizar todas as fotos da conta. Tente novamente.");
      }

      for (const entry of entries) {
        if (!entry.name || entry.name === "." || entry.name === ".." || entry.name.includes("/")) {
          throw new Error("Um dos arquivos da conta tem um caminho inválido.");
        }
        const path = `${folder}/${entry.name}`;
        if (entry.id) {
          if (!path.startsWith(`${userId}/`)) {
            throw new Error("Um dos arquivos não pertence à conta que está sendo excluída.");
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
      throw new Error("Não foi possível remover todas as fotos. Tente novamente.");
    }
  }
}

async function listUserOwnedStorageObjects(
  adminClient: ReturnType<typeof createClient>,
  userId: string,
) {
  const { data: objects, error } = await adminClient.rpc("admin_user_storage_objects", {
    target_user_id: userId,
  });
  if (error) {
    console.error("Falha ao localizar arquivos pertencentes à conta:", error);
    throw new Error("Não foi possível localizar todos os arquivos da conta. Tente novamente.");
  }

  const pathsByBucket = new Map<string, Set<string>>();
  for (const object of objects || []) {
    if (
      !object ||
      typeof object.bucket_id !== "string" ||
      !object.bucket_id ||
      typeof object.name !== "string" ||
      !object.name
    ) {
      throw new Error("Um dos arquivos da conta tem dados inválidos.");
    }
    const paths = pathsByBucket.get(object.bucket_id) || new Set<string>();
    paths.add(object.name);
    pathsByBucket.set(object.bucket_id, paths);
  }
  return pathsByBucket;
}

export async function deleteUserData(
  adminClient: ReturnType<typeof createClient>,
  userId: string,
) {
  const [adPhotoPaths, profilePhotoPaths, ownedStoragePaths] = await Promise.all([
    listUserStorageObjects(adminClient, STORAGE_BUCKETS[0], userId),
    listUserStorageObjects(adminClient, STORAGE_BUCKETS[1], userId),
    listUserOwnedStorageObjects(adminClient, userId),
  ]);
  const storagePaths = new Map<string, Set<string>>([
    [STORAGE_BUCKETS[0], new Set(adPhotoPaths)],
    [STORAGE_BUCKETS[1], new Set(profilePhotoPaths)],
  ]);
  for (const [bucket, paths] of ownedStoragePaths) {
    const bucketPaths = storagePaths.get(bucket) || new Set<string>();
    for (const path of paths) bucketPaths.add(path);
    storagePaths.set(bucket, bucketPaths);
  }
  for (const [bucket, paths] of storagePaths) {
    await removeStorageObjects(adminClient, bucket, [...paths]);
  }

  const adIds: string[] = [];
  for (let offset = 0; ; offset += ROW_PAGE_SIZE) {
    const { data: ads, error } = await adminClient
      .from("ads")
      .select("id")
      .eq("user_id", userId)
      .range(offset, offset + ROW_PAGE_SIZE - 1);
    if (error) {
      console.error("Falha ao localizar anúncios da conta:", error);
      throw new Error("Não foi possível localizar todos os dados da conta.");
    }
    adIds.push(...(ads || []).map((ad) => ad.id));
    if (!ads || ads.length < ROW_PAGE_SIZE) break;
  }

  const { error: logByUserError } = await adminClient
    .from("moderation_logs")
    .delete()
    .eq("user_id", userId);
  if (logByUserError) {
    console.error("Falha ao remover registros de moderação da conta:", logByUserError);
    throw new Error("Não foi possível remover todos os registros da conta.");
  }
  for (let offset = 0; offset < adIds.length; offset += 100) {
    const { error: logByAdError } = await adminClient
      .from("moderation_logs")
      .delete()
      .in("ad_id", adIds.slice(offset, offset + 100));
    if (logByAdError) {
      console.error("Falha ao remover registros de moderação dos anúncios:", logByAdError);
      throw new Error("Não foi possível remover todos os registros da conta.");
    }
  }

  const { error: featuredAdsError } = await adminClient
    .from("featured_ads")
    .update({ featured_by: null })
    .eq("featured_by", userId);
  if (featuredAdsError) {
    console.error("Falha ao remover a associação de destaques da conta:", featuredAdsError);
    throw new Error("Não foi possível remover todos os dados de destaque da conta.");
  }

  const { error: featuredUsersError } = await adminClient
    .from("featured_users")
    .update({ featured_by: null })
    .eq("featured_by", userId);
  if (featuredUsersError) {
    console.error("Falha ao remover a associação de lojas destacadas da conta:", featuredUsersError);
    throw new Error("Não foi possível remover todos os dados de destaque da conta.");
  }

  for (const table of [
    "account_plans",
    "ad_boosts",
    "admin_users",
    "order_rate_limits",
    "store_orders",
    "featured_users",
  ]) {
    const { error } = await adminClient
      .from(table)
      .delete()
      .eq("user_id", userId);
    if (error) {
      console.error(`Falha ao remover dados da conta da tabela ${table}:`, error);
      throw new Error("Não foi possível remover todos os dados vinculados à conta.");
    }
  }

  const { error: adsDeleteError } = await adminClient
    .from("ads")
    .delete()
    .eq("user_id", userId);
  if (adsDeleteError) {
    console.error("Falha ao remover anúncios da conta:", adsDeleteError);
    throw new Error("Não foi possível remover todos os anúncios da conta.");
  }

  const { error: profileDeleteError } = await adminClient
    .from("user_profiles")
    .delete()
    .eq("user_id", userId);
  if (profileDeleteError) {
    console.error("Falha ao remover o perfil da conta:", profileDeleteError);
    throw new Error("Não foi possível remover o perfil da conta.");
  }

  const { error: authDeleteError } = await adminClient.auth.admin.deleteUser(userId, false);
  if (authDeleteError) {
    console.error("Falha ao remover a conta de autenticação:", authDeleteError);
    throw new Error("Os dados foram removidos, mas não foi possível excluir a conta. Tente novamente.");
  }
}
