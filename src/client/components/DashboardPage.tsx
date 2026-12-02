import React, { useEffect, useState } from "react";
import { api as globalApi, useApi } from "../lib/api";
import type { PanelStatusResponse } from "../types";
import { DashboardContent } from "./DashboardContent";
// @ts-ignore
import "../styles/style.scss";

interface DashboardPageProps {
  user: string;
}

interface MenuItem {
  path: string;
  label: string;
  tag: string;
}

var MENU_ITEMS: MenuItem[] = [
  { path: "/", label: "Início", tag: "Geral" },
  { path: "/workspaces", label: "Workspaces", tag: "Ambientes" },
  { path: "/images", label: "Imagens", tag: "Containers" },
  { path: "/settings", label: "Configurações", tag: "Global" },
];

function isMenuItemActive(pathname: string, itemPath: string): boolean {
  if (itemPath === "/") {
    return pathname === "/";
  }
  return pathname === itemPath || pathname.indexOf(itemPath + "/") === 0;
}

function DashboardMenu({ currentRoute, navigateTo }: { currentRoute: string; navigateTo: (path: string, event?: React.MouseEvent<HTMLAnchorElement>) => void }) {
  return <ul className="sidebar-nav">
    {MENU_ITEMS.map(function (item) {
          var isActive = isMenuItemActive(currentRoute, item.path);
          return (
            <li className="sidebar-nav-item" key={item.path}>
              <a
                href={item.path}
                className={"sidebar-link clearfix" + (isActive ? " sidebar-link-active" : "")}
                onClick={function (e) {
                  navigateTo(item.path, e);
                }}
              >
                <span className="sidebar-link-text">{item.label}</span>
                <span className="sidebar-link-tag">{item.tag}</span>
              </a>
            </li>
          );
        })}
  </ul>
}

export function DashboardPage({ user }: DashboardPageProps) {
  const [displayUser, setDisplayUser] = useState<string>(user);
  const [currentRoute, setCurrentRoute] = useState<string>(function () {
    return window.location.pathname || "/";
  });
  const [menuOpen, setMenuOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  // Atualiza username na barra superior caso alterado em /settings/account
  useEffect(function () {
    function handleUserUpdated(ev: Event) {
      var detail = (ev as CustomEvent<{ username?: string }>).detail;
      if (detail && detail.username) {
        setDisplayUser(detail.username);
      }
    }
    window.addEventListener("starlight:user-updated", handleUserUpdated);
    return function () {
      window.removeEventListener("starlight:user-updated", handleUserUpdated);
    };
  }, []);

  // Cliente API com AbortController vinculado a currentRoute via useEffect
  const api = useApi(currentRoute);

  function navigateTo(path: string, event?: React.MouseEvent<HTMLAnchorElement>) {
    if (event) {
      event.preventDefault();
    }
    setMenuOpen(false);
    if (path === currentRoute) return;
    if (window.history && window.history.pushState) {
      window.history.pushState({}, "", path);
    }
    setCurrentRoute(path);
  }

  // Sincroniza navegação voltar/avançar do navegador
  useEffect(function () {
    function handlePopState() {
      setCurrentRoute(window.location.pathname || "/");
    }
    window.addEventListener("popstate", handlePopState);
    return function () {
      window.removeEventListener("popstate", handlePopState);
    };
  }, []);

  // Cancela também quaisquer chamadas feitas pela instância global api ao mudar de rota
  useEffect(
    function () {
      return function () {
        globalApi.abortAll();
      };
    },
    [currentRoute]
  );

  // Carrega dados específicos conforme a rota ativa (abortando ao trocar de rota)

  function handleLogout() {
    setLoggingOut(true);

    api
      .post("/auth/logout")
      .then(function () {
        window.location.href = "/login";
      })
      .catch(function () {
        window.location.href = "/logout";
      });
  }

  return (
    <div className="dashboard-page">
      <div className="topbar">
        <div className="topbar-inner clearfix">
          <div className="topbar-brand">
            <button
              type="button"
              className="btn btn-outline-light mobile-menu-btn"
              onClick={function () {
                setMenuOpen(!menuOpen);
              }}
            >
              {menuOpen ? "Fechar" : "Menu"}
            </button>
            <span className="topbar-brand-name">Starlight</span>
            <span className="topbar-brand-tag">VPS Panel</span>
          </div>

          <div className="topbar-actions">
            <span className="topbar-user">
              Conectado como <strong>{displayUser}</strong>
            </span>
            <button
              type="button"
              className="btn btn-outline-light"
              onClick={handleLogout}
              disabled={loggingOut}
            >
              {loggingOut ? "Saindo..." : "Sair"}
            </button>
          </div>
        </div>
      </div>

      <div className="dashboard-shell">
        <div className={"sidebar" + (menuOpen ? " sidebar-open" : "")}>
          <div className="sidebar-section-label">Navegação</div>
          
            <DashboardMenu currentRoute={currentRoute} navigateTo={navigateTo} />
          

          <div className="sidebar-footer">
            <div>Starlight Panel</div>
            <div className="sidebar-footer-sub">Powered by RyanPhpJs</div>
          </div>
        </div>

        <div className="dashboard-content">
          <div className="main-container">
            <DashboardContent></DashboardContent>
          </div>
        </div>
      </div>
    </div>
  );
}
