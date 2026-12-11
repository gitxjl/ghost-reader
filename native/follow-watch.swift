// follow-watch：常驻窗口跟随探针
//
// 用法：follow-watch <间隔毫秒> <被跟随应用名或 bundleId 关键字>
// 输出（每行一次，主进程按行解析）：
//   found=<0|1>|vis=<0|1>|x|y|w|h
//
// 说明：
//  - 用 CGWindowList 读窗口框与层叠顺序，不需要辅助功能权限
//  - vis 用遮挡采样算出来：目标窗口被别的窗口盖住超过 8 成就算不可见，
//    这样「被别的软件顶下去」「切换到别的应用」「最小化/隐藏/关闭」都会得到 vis=0
//  - 一次进程常驻轮询，避免反复启动解释器的固定开销

import Cocoa

let args = CommandLine.arguments
let intervalMs = args.count > 1 ? (Int(args[1]) ?? 200) : 200
let targetKey = (args.count > 2 ? args[2] : "ChatGPT").lowercased()
// 自己的窗口 pid（阅读窗），判断前台时排除掉，避免浮窗挡住判断
let excludePid: pid_t = args.count > 3 ? (pid_t(Int(args[3]) ?? 0)) : 0
let dumpMode = args.count > 4 && args[4] == "dump"

/// 候选应用（名字或 bundleId 命中关键字，排除系统辅助进程）
func candidateApps() -> [NSRunningApplication] {
  var out: [NSRunningApplication] = []
  for app in NSWorkspace.shared.runningApplications where !app.isTerminated {
    if app.activationPolicy == .prohibited { continue }
    let name = (app.localizedName ?? "").lowercased()
    let bid = (app.bundleIdentifier ?? "").lowercased()
    if bid.hasPrefix("com.apple.") { continue }
    if bid.hasSuffix(".helper") || bid.contains(".xpc.") { continue }
    if name.contains(targetKey) || bid.contains(targetKey) {
      out.append(app)
    }
  }
  return out
}

struct Win {
  let pid: pid_t
  let rect: CGRect
}

func onScreenWindows() -> [Win] {
  let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
  let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] ?? []
  var out: [Win] = []
  out.reserveCapacity(list.count)
  for info in list {
    guard let layer = info[kCGWindowLayer as String] as? Int, layer == 0 else { continue }
    guard let pid = info[kCGWindowOwnerPID as String] as? pid_t else { continue }
    guard let dict = info[kCGWindowBounds as String] as? [String: Any] else { continue }
    var r = CGRect.zero
    if !CGRectMakeWithDictionaryRepresentation(dict as CFDictionary, &r) { continue }
    if r.width < 60 || r.height < 40 { continue }
    out.append(Win(pid: pid, rect: r))
  }
  return out
}

/// 目标窗口被上层窗口遮挡后剩下的可见比例（16×16 采样）
func visibleRatio(target: CGRect, covers: [CGRect]) -> Double {
  let n = 16
  var free = 0
  for i in 0..<n {
    for j in 0..<n {
      let x = target.minX + target.width * (Double(i) + 0.5) / Double(n)
      let y = target.minY + target.height * (Double(j) + 0.5) / Double(n)
      let p = CGPoint(x: x, y: y)
      var covered = false
      for c in covers where c.contains(p) { covered = true; break }
      if !covered { free += 1 }
    }
  }
  return Double(free) / Double(n * n)
}

func probe() -> String {
  let apps = candidateApps()
  guard !apps.isEmpty else { return "found=0|vis=0|active=0|0|0|0|0" }

  let pids = Set(apps.map { $0.processIdentifier })
  let wins = onScreenWindows()

  // 前台应用 = 排除自身浮窗后，最靠前的那个普通窗口的属主进程
  // 这样在任何子进程里都成立，不依赖 NSRunningApplication.isActive
  var frontPid: pid_t = 0
  for w in wins where w.pid != excludePid { frontPid = w.pid; break }
  let active = pids.contains(frontPid) ? 1 : 0

  // 目标应用可能有多个窗口：主窗口、残留的旧窗口、全屏副本、弹出的小面板（预览/权限/搜索）等。
  // 选法：先算每个窗口的可见比例，再用「可见比例 × 面积」打分——
  // 小面板虽然完全可见，但面积小得多，分数上赢不过主窗口，不会再跟错到小窗上。
  var covers: [CGRect] = []
  var cands: [(rect: CGRect, ratio: Double, area: CGFloat)] = []
  for w in wins {
    if pids.contains(w.pid) {
      if w.rect.width < 200 || w.rect.height < 120 { continue }
      let ratio = visibleRatio(target: w.rect, covers: covers)
      cands.append((w.rect, ratio, w.rect.width * w.rect.height))
    }
    covers.append(w.rect)
  }

  var best: (ratio: Double, rect: CGRect)? = nil
  var bestScore: CGFloat = -1
  if !cands.isEmpty {
    let maxArea = cands.map { $0.area }.max() ?? 0
    for c in cands {
      // 明显小得多的窗口（浮层、小面板）直接不考虑，除非目标应用只有它
      if maxArea > 0 && c.area < maxArea * 0.3 && cands.count > 1 { continue }
      // 完全被盖住的窗口（残留窗/最小化）也不考虑
      if c.ratio <= 0.05 { continue }
      let score = CGFloat(c.ratio) * c.area
      if score > bestScore {
        bestScore = score
        best = (c.ratio, c.rect)
      }
    }
    // 都不可见时，退回面积最大的那个，保证还能算出位置（由主进程判断要不要显示）
    if best == nil {
      if let big = cands.max(by: { $0.area < $1.area }) { best = (big.ratio, big.rect) }
    }
  }

  if let b = best {
    let vis = b.ratio > 0.2 ? 1 : 0
    return "found=1|vis=\(vis)|active=\(active)|\(Int(b.rect.origin.x.rounded()))|\(Int(b.rect.origin.y.rounded()))|\(Int(b.rect.width.rounded()))|\(Int(b.rect.height.rounded()))"
  }
  return "found=0|vis=0|active=\(active)|0|0|0|0"
}

setbuf(stdout, nil)
while true {
  if dumpMode {
    let ws = onScreenWindows()
    print(ws.prefix(8).map { "\($0.pid)@\(Int($0.rect.origin.x)),\(Int($0.rect.origin.y)),\(Int($0.rect.width))x\(Int($0.rect.height))" }.joined(separator: " "))
    fflush(stdout)
    usleep(useconds_t(max(80, intervalMs) * 1000))
    continue
  }
  print(probe())
  fflush(stdout)
  usleep(useconds_t(max(80, intervalMs) * 1000))
}