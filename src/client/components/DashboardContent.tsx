import { Page, Switch } from "../lib/page";
import Index from "../pages/Index";
import WorkspaceList from "../pages/workspaces/List";
import WorkspaceCreate from "../pages/workspaces/Create";
import WorkspaceEdit from "../pages/workspaces/Edit";
import WorkspaceDatabaseService from "../pages/workspaces/DatabaseService";
import WorkspaceAppServiceCreate from "../pages/workspaces/AppServiceCreate";
import WorkspaceAppServiceEnv from "../pages/workspaces/service/EnvPage";
import WorkspaceAppServiceDomains from "../pages/workspaces/service/DomainsPage";
import WorkspaceAppServiceNetwork from "../pages/workspaces/service/NetworkPage";
import WorkspaceAppServiceResources from "../pages/workspaces/service/ResourcesPage";
import WorkspaceAppServiceConfig from "../pages/workspaces/service/ConfigPage";
import WorkspaceAppServiceTraefik from "../pages/workspaces/service/TraefikPage";
import WorkspaceAppServiceCron from "../pages/workspaces/service/CronPage";
import WorkspaceAppServiceFiles from "../pages/workspaces/service/FilesPage";
import WorkspaceAppServiceCerts from "../pages/workspaces/service/CertsPage";
import WorkspaceAppServiceGit from "../pages/workspaces/service/GitPage";
import WorkspaceAppServiceBackups from "../pages/workspaces/service/BackupsPage";
import WorkspaceAppServiceWebhooks from "../pages/workspaces/service/WebhookPage";
import WorkspaceAppService from "../pages/workspaces/AppService";
import WorkspaceView from "../pages/workspaces/View";
import ImageList from "../pages/images/List";
import ImageCreate from "../pages/images/Create";
import ImagePull from "../pages/images/Pull";
import ImageImport from "../pages/images/Import";
import ImageEdit from "../pages/images/Edit";
import ImageView from "../pages/images/View";
import SettingsBackupProviders from "../pages/settings/BackupProvidersPage";
import SettingsGit from "../pages/settings/GitSettingsPage";
import SettingsAccount from "../pages/settings/AccountSettingsPage";
import SettingsIndex from "../pages/settings/SettingsIndex";

export function DashboardContent() {
  return (
    <Switch>
      {Index}
      {WorkspaceList}
      {WorkspaceCreate}
      {WorkspaceDatabaseService}
      {WorkspaceAppServiceCreate}
      {WorkspaceAppServiceEnv}
      {WorkspaceAppServiceDomains}
      {WorkspaceAppServiceNetwork}
      {WorkspaceAppServiceResources}
      {WorkspaceAppServiceConfig}
      {WorkspaceAppServiceTraefik}
      {WorkspaceAppServiceCron}
      {WorkspaceAppServiceFiles}
      {WorkspaceAppServiceCerts}
      {WorkspaceAppServiceGit}
      {WorkspaceAppServiceBackups}
      {WorkspaceAppServiceWebhooks}
      {WorkspaceAppService}
      {WorkspaceEdit}
      {WorkspaceView}
      {ImageList}
      {ImageCreate}
      {ImagePull}
      {ImageImport}
      {ImageEdit}
      {ImageView}
      {SettingsBackupProviders}
      {SettingsGit}
      {SettingsAccount}
      {SettingsIndex}
      <Page url="*url" route={() => <div>404 Not Found - {Date.now()} </div>} />
    </Switch>
  );
}
