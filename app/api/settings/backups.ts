import { RouteError, route, z } from "@app/router";
import { testBackupProviderConnection } from "../../../src/sys/backups";
import {
  createBackupProvider,
  deleteBackupProvider,
  listBackupProviders,
  setDefaultBackupProvider,
  updateBackupProvider,
} from "../../../src/sys/globalSettings";

const providerFieldsSchema = {
  name: z.string().trim().min(2).max(80).optional(),
  type: z.enum(["local", "s3", "webdav", "sftp"]).optional(),
  isDefault: z.boolean().optional(),
  localDir: z.string().max(500).optional(),
  s3Endpoint: z.string().max(500).optional(),
  s3Region: z.string().max(64).optional(),
  s3Bucket: z.string().max(200).optional(),
  s3Prefix: z.string().max(256).optional(),
  s3AccessKeyId: z.string().max(256).optional(),
  s3SecretAccessKey: z.string().max(512).optional(),
  s3ForcePathStyle: z.boolean().optional(),
  webdavUrl: z.string().max(500).optional(),
  webdavUsername: z.string().max(200).optional(),
  webdavPassword: z.string().max(512).optional(),
  webdavBasePath: z.string().max(256).optional(),
  sftpHost: z.string().max(256).optional(),
  sftpPort: z.number().int().min(1).max(65535).optional(),
  sftpUsername: z.string().max(200).optional(),
  sftpPassword: z.string().max(512).optional(),
  sftpRemoteDir: z.string().max(500).optional(),
  sftpHostKey: z.string().max(2048).optional(),
};

export const get = route(async () => {
  return { providers: listBackupProviders() };
});

export const post = route(
  {
    body: {
      action: z.enum(["create", "test", "setDefault"]).optional(),
      id: z.string().trim().max(64).optional(),
      ...providerFieldsSchema,
    },
  },
  async ({ body, success }) => {
    const action = body.action || "create";

    if (action === "test") {
      if (!body.id) throw new RouteError(400, "Informe o ID do provedor para testar.");
      return await testBackupProviderConnection(body.id);
    }

    if (action === "setDefault") {
      if (!body.id) throw new RouteError(400, "Informe o ID do provedor padrão.");
      const providers = await setDefaultBackupProvider(body.id);
      return { providers };
    }

    if (!body.name || !body.type) {
      throw new RouteError(400, "Informe o nome e o tipo do provedor de backup.");
    }

    const providers = await createBackupProvider({
      name: body.name,
      type: body.type,
      isDefault: body.isDefault,
      localDir: body.localDir,
      s3Endpoint: body.s3Endpoint,
      s3Region: body.s3Region,
      s3Bucket: body.s3Bucket,
      s3Prefix: body.s3Prefix,
      s3AccessKeyId: body.s3AccessKeyId,
      s3SecretAccessKey: body.s3SecretAccessKey,
      s3ForcePathStyle: body.s3ForcePathStyle,
      webdavUrl: body.webdavUrl,
      webdavUsername: body.webdavUsername,
      webdavPassword: body.webdavPassword,
      webdavBasePath: body.webdavBasePath,
      sftpHost: body.sftpHost,
      sftpPort: body.sftpPort,
      sftpUsername: body.sftpUsername,
      sftpPassword: body.sftpPassword,
      sftpRemoteDir: body.sftpRemoteDir,
      sftpHostKey: body.sftpHostKey,
    });
    return success({ providers }, 201);
  }
);

export const put = route(
  {
    body: {
      id: z.string().trim().min(1).max(64),
      name: z.string().trim().min(2).max(80),
      type: z.enum(["local", "s3", "webdav", "sftp"]),
      isDefault: z.boolean().optional(),
      localDir: z.string().max(500).optional(),
      s3Endpoint: z.string().max(500).optional(),
      s3Region: z.string().max(64).optional(),
      s3Bucket: z.string().max(200).optional(),
      s3Prefix: z.string().max(256).optional(),
      s3AccessKeyId: z.string().max(256).optional(),
      s3SecretAccessKey: z.string().max(512).optional(),
      s3ForcePathStyle: z.boolean().optional(),
      webdavUrl: z.string().max(500).optional(),
      webdavUsername: z.string().max(200).optional(),
      webdavPassword: z.string().max(512).optional(),
      webdavBasePath: z.string().max(256).optional(),
      sftpHost: z.string().max(256).optional(),
      sftpPort: z.number().int().min(1).max(65535).optional(),
      sftpUsername: z.string().max(200).optional(),
      sftpPassword: z.string().max(512).optional(),
      sftpRemoteDir: z.string().max(500).optional(),
      sftpHostKey: z.string().max(2048).optional(),
    },
  },
  async ({ body }) => {
    const providers = await updateBackupProvider(body.id, {
      name: body.name,
      type: body.type,
      isDefault: body.isDefault,
      localDir: body.localDir,
      s3Endpoint: body.s3Endpoint,
      s3Region: body.s3Region,
      s3Bucket: body.s3Bucket,
      s3Prefix: body.s3Prefix,
      s3AccessKeyId: body.s3AccessKeyId,
      s3SecretAccessKey: body.s3SecretAccessKey,
      s3ForcePathStyle: body.s3ForcePathStyle,
      webdavUrl: body.webdavUrl,
      webdavUsername: body.webdavUsername,
      webdavPassword: body.webdavPassword,
      webdavBasePath: body.webdavBasePath,
      sftpHost: body.sftpHost,
      sftpPort: body.sftpPort,
      sftpUsername: body.sftpUsername,
      sftpPassword: body.sftpPassword,
      sftpRemoteDir: body.sftpRemoteDir,
      sftpHostKey: body.sftpHostKey,
    });
    return { providers };
  }
);

const remove = route(
  {
    body: {
      id: z.string().trim().min(1).max(64),
    },
  },
  async ({ body }) => {
    const providers = await deleteBackupProvider(body.id);
    return { providers };
  }
);

export { remove as delete };
