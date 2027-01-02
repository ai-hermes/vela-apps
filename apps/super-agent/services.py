"""Narrow Vela and GitHub API clients for the server-side commands."""

import base64
import json
import re
from http.client import HTTPException
from socket import gaierror
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from s0 import LIMIT, Rejected, json_load, object_at, positive


SHA = re.compile(r"[a-f0-9]{40}")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class UpstreamError(Rejected):
    def __init__(self, message, *, http_status=None, unsent=False):
        super().__init__(message, 502)
        self.http_status = http_status
        self.unsent = unsent

    @property
    def definitely_rejected(self):
        # Unrecognized statuses and timeout responses can come from an intermediary.
        return self.unsent or self.http_status in (400, 401, 403, 404, 405, 413, 415, 422, 429)


class GitHubCredentialError(UpstreamError):
    pass


class GitHubRateLimit(UpstreamError):
    def __init__(self, *, http_status, retry_after=0, reset_at=0):
        super().__init__(f"GitHub rate limit (HTTP {http_status})", http_status=http_status)
        self.retry_after = retry_after
        self.reset_at = reset_at


def rate_limit_header(headers, name):
    value = headers.get(name, "") if headers is not None else ""
    return int(value) if re.fullmatch(r"[0-9]{1,12}", value) else 0


def github_http_error(error):
    if error.code == 401:
        return GitHubCredentialError("GitHub rejected S0_GITHUB_TOKEN (HTTP 401); use a fresh token",
                                     http_status=401)
    if error.code not in (403, 429):
        return None
    headers = error.headers
    exhausted = headers is not None and headers.get("X-RateLimit-Remaining") == "0"
    retry_after = rate_limit_header(headers, "Retry-After")
    reset_at = rate_limit_header(headers, "X-RateLimit-Reset") if exhausted else 0
    if error.code == 403 and not (exhausted or retry_after):
        # GitHub can identify a secondary limit in the body alone. Keep ordinary 403s ticket-local.
        try:
            data = json_load(error.read(4096))
        except (OSError, HTTPException, ValueError, RecursionError):
            return None
        message = data.get("message") if isinstance(data, dict) else None
        if not isinstance(message, str) or not any(
            phrase in message.lower() for phrase in ("secondary rate limit", "api rate limit exceeded")
        ):
            return None
    return GitHubRateLimit(http_status=error.code, retry_after=retry_after, reset_at=reset_at)


class JsonAPI:
    def __init__(self, origin, token, *, github=False):
        url = urlsplit(origin)
        loopback = url.hostname in ("localhost", "127.0.0.1", "::1")
        if not (url.hostname and (url.scheme == "https" or (loopback and url.scheme == "http"))
                and not (url.path or url.username or url.password or url.query or url.fragment)
                and origin == f"{url.scheme}://{url.netloc}" and token):
            raise ValueError("expected an API origin and credential")
        self.origin = origin
        self.github = github
        self.headers = {"Authorization": "Bearer " + token, "Accept": "application/json",
                        "User-Agent": "vela-super-agent-s0", "Content-Type": "application/json"}
        if github:
            self.headers.update({"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"})
        self.opener = build_opener(NoRedirect())

    def __call__(self, method, path, body=None, *, missing=False):
        request = Request(self.origin + path, headers=self.headers, method=method,
                          data=None if body is None else json.dumps(body).encode())
        try:
            response = self.opener.open(request, timeout=10)
        except HTTPError as error:
            with error:
                if missing and error.code == 404:
                    return None
                if self.github:
                    classified = github_http_error(error)
                    if classified is not None:
                        raise classified from None
            raise UpstreamError(f"upstream {method} returned HTTP {error.code}", http_status=error.code) from None
        except URLError as error:
            unsent = isinstance(error.reason, (gaierror, ConnectionRefusedError))
            raise UpstreamError(f"upstream {method} response unavailable", unsent=unsent) from None
        except (OSError, HTTPException):
            raise UpstreamError(f"upstream {method} response unavailable") from None
        try:
            with response:
                raw = response.read(4 * LIMIT + 1)
            if len(raw) > 4 * LIMIT:
                raise UpstreamError("upstream response too large")
            data = json_load(raw)
            if not isinstance(data, (dict, list)):
                raise ValueError("expected an object or array")
            return data
        except (OSError, HTTPException, ValueError, RecursionError):
            raise UpstreamError(f"upstream {method} response unavailable or invalid") from None


class Vela:
    def __init__(self, api, tenant, agent):
        self.api, self.tenant, self.agent = api, tenant, agent

    def check_binding(self, mandate):
        if [self.api.origin, self.tenant, self.agent] != mandate["vela"]:
            raise Rejected("Vela configuration differs from the ticket binding")

    def check_dedicated(self):
        response = self.api("GET", f"/v1/agents/{self.agent}")
        agent = object_at(response, "agent") if isinstance(response, dict) else {}
        if (agent.get("id"), agent.get("tenantId"), agent.get("isolationPolicy")) != (
            self.agent, self.tenant, "dedicated"
        ) or agent.get("enabled") is not True:
            raise Rejected("Vela Agent must be enabled and explicitly dedicated to each aggregate")

    def submit(self, ticket, prompt, *, request_id=None, aggregate_id=None):
        response = self.api("POST", f"/v1/agents/{self.agent}/requests",
                            {"requestId": request_id or ticket, "aggregateId": aggregate_id or ticket, "prompt": prompt})
        return response["request"]

    def input(self, assignment, key, text):
        return self.api("POST", f"/v1/requests/{assignment}/input", {"idempotencyKey": key, "kind": "message", "payload": {"text": text, "mode": "followUp"}})

    def request(self, assignment):
        return self.api("GET", f"/v1/requests/{assignment}")["request"]


def sha(value):
    if not isinstance(value, str) or not SHA.fullmatch(value):
        raise Rejected("upstream returned an invalid Git object ID", 502)
    return value


class GitHub:
    def __init__(self, api, mandate):
        self.api = api
        self.mandate = mandate
        self.path = "/repos/" + mandate["repository"]

    def check_repository(self):
        installation = self.api("GET", "/installation/repositories?per_page=2")
        repositories = installation.get("repositories")
        if (installation.get("total_count") != 1 or not isinstance(repositories, list)
                or len(repositories) != 1 or repositories[0].get("id") != self.mandate["repository_id"]):
            raise Rejected("publisher installation token must be scoped to the one demo repository")
        repo = self.api("GET", self.path)
        if (repo.get("id"), repo.get("full_name"), repo.get("default_branch")) != (
            self.mandate["repository_id"], self.mandate["repository"], self.mandate["base"]
        ) or repo.get("archived") or repo.get("disabled"):
            raise Rejected("GitHub repository identity or state differs from the Mandate")

    def ref(self, branch, *, missing=False):
        ref = "refs/heads/" + branch
        value = self.api("GET", self.path + "/git/ref/" + quote(ref[5:]), missing=missing)
        if value is None and missing:
            return None
        if not isinstance(value, dict) or value.get("ref") != ref or value["object"]["type"] != "commit":
            raise Rejected("unexpected GitHub branch reference")
        return sha(value["object"]["sha"])

    def tree_for(self, commit):
        return sha(self.api("GET", self.path + f"/git/commits/{commit}")["tree"]["sha"])

    def verify_base_history(self, pinned, current):
        if current == pinned:
            return
        comparison = self.api("GET", self.path + f"/compare/{pinned}...{current}?per_page=1")
        if comparison.get("status") != "ahead" or object_at(comparison, "merge_base_commit").get("sha") != pinned:
            raise Rejected("the base branch no longer contains the inspected commit")

    def document(self, tree, path):
        parts = path.split("/")
        for index, component in enumerate(parts):
            response = self.api("GET", self.path + f"/git/trees/{tree}")
            if response.get("truncated") is not False:
                raise Rejected("cannot inspect a truncated Git tree")
            entries = [entry for entry in response["tree"] if entry["path"] == component]
            if len(entries) != 1:
                raise Rejected("authorized document or link target does not exist")
            entry = entries[0]
            expected = ("100644", "blob") if index == len(parts) - 1 else ("040000", "tree")
            if (entry["mode"], entry["type"]) != expected:
                raise Rejected("expected an ordinary Markdown file")
            tree = sha(entry["sha"])
        return tree

    def blob(self, object_id):
        blob = self.api("GET", self.path + f"/git/blobs/{object_id}")
        if blob.get("encoding") != "base64" or type(blob.get("size")) is not int or not 0 <= blob["size"] <= LIMIT:
            raise Rejected("expected a bounded Markdown blob")
        raw = base64.b64decode(blob["content"].replace("\n", ""), validate=True)
        if len(raw) != blob["size"]:
            raise Rejected("GitHub blob size mismatch", 502)
        return raw

    def write_tree(self, plan, text):
        return sha(self.api("POST", self.path + "/git/trees", {
            "base_tree": plan["tree"],
            "tree": [{"path": plan["path"], "mode": "100644", "type": "blob", "content": text}],
        })["sha"])

    def prepare_commit(self, plan, text, ticket, previous_branch):
        tree = self.write_tree(plan, text)
        parents = [plan["base"]]
        if previous_branch is not None:
            parents.append(previous_branch)
        return self.checked_commit(tree, parents, f"Repair documentation link ({ticket})")

    def commit_on_head(self, plan, text, ticket, parent):
        return self.checked_commit(self.write_tree(plan, text), [parent],
                                   f"Apply follow-up documentation link repair ({ticket})")

    def checked_commit(self, tree, parents, message):
        # Omit author and committer so GitHub attributes the object to the current token.
        result = self.api("POST", self.path + "/git/commits", {
            "message": message, "tree": tree, "parents": parents,
        })
        author = object_at(result, "author")
        email = author.get("email")
        expected = rf"{self.mandate['publisher_id']}\+[A-Za-z0-9-]+\[bot\]@users\.noreply\.github\.com"
        if not isinstance(email, str) or not re.fullmatch(expected, email):
            raise Rejected("GitHub commit author does not match the configured publisher bot")
        return sha(result["sha"])

    def check_publisher(self, commit):
        # An existing commit attests to an older token, so retries need a fresh check.
        self.checked_commit(self.tree_for(commit), [commit], "Verify publisher identity")

    def create_branch(self, commit):
        self.api("POST", self.path + "/git/refs", {"ref": "refs/heads/" + self.mandate["branch"], "sha": commit})

    def advance_branch(self, previous, commit):
        branch = self.mandate["branch"]
        if self.ref(branch, missing=True) != previous or self.find_pr() is not None:
            raise Rejected("ticket branch or pull request changed before the ref update")
        self.api("PATCH", self.path + "/git/refs/heads/" + quote(branch), {"sha": commit, "force": False})

    def advance_pr_branch(self, previous, commit, number):
        branch = self.mandate["branch"]
        if self.ref(branch, missing=True) != previous:
            raise Rejected("ticket branch changed before the follow-up update")
        pr = self.pr(number)
        if (object_at(pr, "head").get("ref") != branch
                or object_at(pr, "base").get("ref") != self.mandate["base"]):
            raise Rejected("pull request identity differs from the ticket")
        self.api("PATCH", self.path + "/git/refs/heads/" + quote(branch), {"sha": commit, "force": False})

    def find_pr(self):
        owner = self.mandate["repository"].split("/", 1)[0]
        query = urlencode({"state": "all", "head": f"{owner}:{self.mandate['branch']}", "per_page": 2})
        pulls = self.api("GET", self.path + "/pulls?" + query)
        if not isinstance(pulls, list) or len(pulls) > 1:
            raise Rejected("ambiguous ticket branch pull requests")
        return self.pr(pulls[0]["number"]) if pulls else None

    def pr(self, number):
        if type(number) is not int or number < 1:
            raise Rejected("invalid pull request number", 502)
        return self.api("GET", self.path + f"/pulls/{number}")

    def create_pr(self, title, body):
        return self.api("POST", self.path + "/pulls", {
            "title": title, "body": body, "head": self.mandate["branch"], "base": self.mandate["base"], "draft": True,
        })

    def update_title(self, number, title):
        return self.api("PATCH", self.path + f"/pulls/{number}", {"title": title})

    def verify_pr(self, pr, expected_sha, marker, *, identity_only=False):
        if not isinstance(pr, dict):
            raise Rejected("invalid pull request response", 502)
        head, base = object_at(pr, "head"), object_at(pr, "base")
        body = pr.get("body")
        if (object_at(pr, "user").get("id") != self.mandate["publisher_id"]
                or head.get("ref") != self.mandate["branch"]
                or base.get("ref") != self.mandate["base"]
                or any(object_at(ref, "repo").get("id") != self.mandate["repository_id"] for ref in (head, base))
                or not isinstance(body, str) or marker not in body.splitlines()
                or type(pr.get("number")) is not int or pr["number"] < 1
                or pr.get("state") not in ("open", "closed")):
            raise Rejected("pull request identity differs from the ticket")
        if not identity_only and head.get("sha") != expected_sha:
            raise Rejected("pull request identity differs from the ticket")

    def reply_path(self):
        number = self.mandate["issue_number"]
        if not positive(number):
            raise Rejected("invalid issue number")
        return self.path + f"/issues/{number}/comments"

    def verify_reply(self, comment, body):
        if (not isinstance(comment, dict) or not positive(comment.get("id"))
                or object_at(comment, "user").get("id") != self.mandate["publisher_id"]
                or comment.get("body") != body):
            raise Rejected("issue reply identity differs from the ticket")
        return comment["id"]

    def find_reply(self, body, marker):
        path = self.reply_path()
        for page in range(1, 101):
            comments = self.api("GET", f"{path}?per_page=30&page={page}")
            if not isinstance(comments, list) or len(comments) > 30 or any(
                not isinstance(comment, dict) for comment in comments
            ):
                raise Rejected("invalid issue comments response")
            for comment in comments:
                text = comment.get("body")
                if (isinstance(text, str) and marker in text.splitlines()
                        and object_at(comment, "user").get("id") == self.mandate["publisher_id"]):
                    return self.verify_reply(comment, body)
            if len(comments) < 30:
                return None
        raise Rejected("issue comment search limit reached")

    def create_reply(self, body):
        return self.verify_reply(self.api("POST", self.reply_path(), {"body": body}), body)
