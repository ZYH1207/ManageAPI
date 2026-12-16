/**
 * 贡献者页：从 GitHub API 拉取贡献者与仓库 Star 数。
 * 页面里写了一份快照作为兜底；接口失败、限流或断网时保持快照。
 */
(function () {
  'use strict'

  var REPO = 'ZYH1207/ManageAPI'
  var grid = document.getElementById('contributors-grid')
  if (!grid) return

  var isEN = (document.documentElement.lang || '').toLowerCase().indexOf('en') === 0
  var STR = isEN
    ? { commits: 'commits', joinTitle: 'Be the next contributor', joinMeta: 'Join us' }
    : { commits: '次提交', joinTitle: '成为下一个贡献者', joinMeta: '欢迎加入' }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    })
  }

  function joinCard() {
    return (
      '<a class="contributor contributor-join" href="#join">' +
      '<span class="plus" aria-hidden="true">+</span>' +
      '<span class="contributor-name">' + STR.joinTitle + '</span>' +
      '<span class="contributor-meta">' + STR.joinMeta + '</span>' +
      '</a>'
    )
  }

  function renderContributors(list) {
    if (!Array.isArray(list) || list.length === 0) return
    var html = list
      .map(function (c) {
        var login = c.login || c.name || 'anonymous'
        var url = c.html_url || 'https://github.com/' + login
        var avatar = c.avatar_url || ''
        return (
          '<a class="contributor" href="' + esc(url) + '" target="_blank" rel="noopener">' +
          (avatar
            ? '<img src="' + esc(avatar) + '" alt="' + esc(login) + '" width="64" height="64" loading="lazy" decoding="async">'
            : '<span class="plus" aria-hidden="true">' + esc(login.slice(0, 1).toUpperCase()) + '</span>') +
          '<span class="contributor-name">' + esc(login) + '</span>' +
          '<span class="contributor-meta">' + (c.contributions || 0) + ' ' + STR.commits + '</span>' +
          '</a>'
        )
      })
      .join('')
    grid.innerHTML = html + joinCard()

    var countEl = document.getElementById('stat-contributors')
    var commitEl = document.getElementById('stat-commits')
    if (countEl) countEl.textContent = String(list.length)
    if (commitEl) {
      var total = list.reduce(function (sum, c) { return sum + (c.contributions || 0) }, 0)
      commitEl.textContent = String(total)
    }
  }

  function fetchJson(url, timeoutMs) {
    var ctrl = new AbortController()
    var timer = setTimeout(function () { ctrl.abort() }, timeoutMs)
    return fetch(url, {
      signal: ctrl.signal,
      headers: { Accept: 'application/vnd.github+json' },
    })
      .then(function (res) { return res.ok ? res.json() : null })
      .catch(function () { return null })
      .then(function (data) { clearTimeout(timer); return data })
  }

  if (window.fetch && window.AbortController) {
    fetchJson('https://api.github.com/repos/' + REPO + '/contributors?per_page=100', 5000).then(function (list) {
      if (list) renderContributors(list)
    })
    fetchJson('https://api.github.com/repos/' + REPO, 5000).then(function (repo) {
      if (!repo) return
      var stars = document.getElementById('stat-stars')
      if (stars && typeof repo.stargazers_count === 'number') stars.textContent = String(repo.stargazers_count)
      var issues = document.getElementById('gh-issues')
      if (issues && typeof repo.open_issues_count === 'number') issues.textContent = String(repo.open_issues_count)
    })
  }
})()
