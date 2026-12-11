/*
=========================================================
MAIN APPLICATION ENTRY POINT
=========================================================
*/

import { route, stripBase } from "./basePath.js";
import { router, navigate } from "./router.js";
import { Navbar, refreshNavAuth } from "../components/navbar.js";
import { Footer } from "../components/footer.js";
import {
  supabase,
  clearAuthCache
} from "./api.js";
import { AIAdvisor } from "../components/aiAdvisor.js";

const nav =
document.getElementById(
  "navbar"
);

const foot =
document.getElementById(
  "footer"
);

/* =========================================
🔥 SINGLE INIT LAYOUT
========================================= */

let layoutInitialized =
false;

function initLayout(){

  if(layoutInitialized){
    return;
  }

  if(nav){
    nav.innerHTML = Navbar();
  }

  if(foot){
    foot.innerHTML = Footer();
  }

  layoutInitialized = true;

}

initLayout();

async function handleAuthRedirect(){

  const hash = window.location.hash;

  if(!hash) return;

  const params = new URLSearchParams(hash.substring(1));

  const type = params.get("type");

  /* ======================
  PASSWORD RESET FLOW (PHASE 11)
  ====================== */

  if(type === "recovery"){

    /* The recovery link is consumed entirely by
       Supabase Auth (its own session handling) —
       the app never reads, moves or logs the
       tokens. The URL fragment is intentionally
       left untouched so the auth client can
       finish consuming it; only a boolean marker
       is kept (never session/token data). */

    window.__HUFA_PASSWORD_RECOVERY__ = true;

    if(stripBase(window.location.pathname) !== "/reset-password"){

      /* Hand off to the dedicated recovery
         destination page, preserving the current
         fragment. The initial renderApp() below
         then renders /reset-password. */

      history.pushState(
        {
          path: "/reset-password",
          scroll: 0
        },
        "",
        route("/reset-password") + window.location.hash
      );

    }

    return;
  }

  /* ======================
  NORMAL LOGIN CONFIRM
  ====================== */

if(hash.includes("access_token")){

  const { data } = await supabase.auth.getSession();

  if(data.session){

    // 🔥 ONLY redirect IF user is on login page
    // PHASE 3 — signup verification uses emailRedirectTo appUrl dashboard,
    // so fresh links land on protected dashboard route where router guard and
    // MFA gate apply normally. If Supabase falls back to Site URL root, a
    // signup verification hash on root is forwarded ONCE to dashboard.
    // Hash-gated plus boot-only with hash cleared below, so no loop and no
    // repeat navigation on later auth events. Recovery, MFA, admin untouched.
    const logicalPath = stripBase(window.location.pathname);

    if(
      logicalPath === "/login" ||
      (type === "signup" && logicalPath === "/")
    ){
      navigate("/dashboard");
    }

window.location.hash = "";

requestAnimationFrame(
async ()=>{

await renderApp();

}
);
  }

}

}

await Promise.resolve(
handleAuthRedirect()
);

/*
=========================================================
INITIAL ROUTE (FIXED WITH ICON SUPPORT)
=========================================================
*/

let renderInProgress = false;

window.renderApp = async function(){

  if(renderInProgress){
    return;
  }

  renderInProgress = true;

  try{

await router();

if(
window.lucide &&
typeof lucide.createIcons === "function"
){

requestAnimationFrame(()=>{

lucide.createIcons();

});

}

  }finally{

    renderInProgress = false;

  }

};

// initial load
await renderApp();

/*
=========================================================
HANDLE BACK BUTTON
=========================================================
*/

window.addEventListener(
"popstate",
(event)=>{

requestAnimationFrame(
async ()=>{

if(renderInProgress){
return;
}

await renderApp();

const state =
event.state || history.state;

if(
state &&
typeof state.scroll === "number"
){

window.scrollTo(
0,
state.scroll
);

}else{

requestAnimationFrame(()=>{

window.scrollTo(
0,
0
);

});

}

}
);

}
);

/* =========================================
AUTH STATE IS NOW FULLY MANAGED
INSIDE api.js
========================================= */

let authEventQueue = Promise.resolve();

window.addEventListener(
"authChanged",
 (authEvent)=>{

authEventQueue = authEventQueue
  .then(async ()=>{
    const authEventType = authEvent?.detail?.event;

    /* Supabase fires INITIAL_SESSION after boot and refreshes access tokens
       in the background. Neither changes the rendered application. */
    if(authEventType === "INITIAL_SESSION" || authEventType === "TOKEN_REFRESHED"){
      return;
    }

    /* Keep account-related navigation controls in sync without rebuilding
       the current route or its forms. */
    if(authEventType === "USER_UPDATED"){
      await refreshNavAuth();
      return;
    }

    if(authEventType === "SIGNED_IN" && !authEvent?.detail?.identityChanged){
      await refreshNavAuth();
      return;
    }

    if(nav){
      nav.innerHTML = Navbar();
    }

    await refreshNavAuth();
    await renderApp();
  })
  .catch(error=>{
    if(window.DEBUG_AUTH){
      console.error("Auth event handling failed", error);
    }
  });

}
);
