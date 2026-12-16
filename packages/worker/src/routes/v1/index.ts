import { Hono } from "hono";
import type { AppContext } from "../../bindings.js";
import activity from "./activity.js";
import admin from "./admin.js";
import docs from "./docs.js";
import github from "./github.js";
import github_app from "./github-app.js";
import issues from "./issues.js";
import reviews from "./reviews.js";
import signoffs from "./signoffs.js";
import goals from "./goals.js";
import hooks from "./hooks.js";
import inbox from "./inbox.js";
import keys from "./keys.js";
import milestones from "./milestones.js";
import pipelines_dashboard from "./pipelines-dashboard.js";
import pipelines_proxy from "./pipelines.js";
import projects from "./projects.js";
import pulse from "./pulse.js";
import scanning from "./scanning.js";
import tags from "./tags.js";
import tasks from "./tasks.js";
import user from "./user.js";

const app = new Hono<AppContext>();

app.get("/", (c) => c.json({ version: "1", status: "ok" }));

app.route("/admin", admin);
app.route("/projects", projects);
app.route("/tasks", tasks);
app.route("/milestones", milestones);
app.route("/goals", goals);
app.route("/keys", keys);
app.route("/hooks", hooks);
app.route("/docs", docs);
app.route("/signoffs", signoffs);
app.route("/reviews", reviews);
app.route("/github", github);
app.route("/github", github_app);
app.route("/issues", issues);
app.route("/inbox", inbox);
app.route("/user", user);
app.route("/tags", tags);
app.route("/activity", activity);
app.route("/pulse", pulse);
app.route("/pipelines", pipelines_dashboard);
app.route("/", pipelines_proxy);

app.route("/projects", scanning);

app.route("/", projects);

app.route("/", user);

export default app;
