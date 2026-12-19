# frozen_string_literal: true

# TO-BE(대상) GitLab에 export_merged_mrs.rb가 뽑은 병합 MR을 같은 번호·병합 상태로 넣는다.
# GitLab API로는 병합 MR을 만들 수 없어 모델로 직접 넣음 → 실행 전 대상 백업(스냅샷) 필수.
#
#   sudo IN=/tmp/merged_mrs.json gitlab-rails runner /path/import_merged_mrs.rb            # 점검만(DRY_RUN=1 기본)
#   sudo IN=/tmp/merged_mrs.json DRY_RUN=0 gitlab-rails runner /path/import_merged_mrs.rb  # 실제로 넣음
#
# 전제: 소스 싱크로 대상 저장소에 커밋(브랜치·태그)이 있고, 사용자·라벨·마일스톤도 먼저 맞춰 둠
# FALLBACK_USER  대상에 없는 작성자 대신 쓸 사용자(기본: Ghost 사용자). 본문 앞에 원래 작성자를 적음
# SKIP_PROJECTS  넣지 않을 프로젝트 전체 경로(쉼표 구분, 대소문자 무시). 그룹 경로를 적으면 그 하위 프로젝트 전체를 뺌
#   예: SKIP_PROJECTS=grp/legacy-app,old-group
# FORCE=1        커밋이 없거나 부가 항목(변경 내용·승인·댓글 등) 넣기가 실패해도 MR 자체는 넣음. 실패한 항목만 빼고 결과에 적음
#
# 같은 번호의 MR이 대상에 이미 있으면 건너뜀(다시 실행해도 안전). 알림·웹훅·파이프라인은 만들지 않음

require 'json'

data = JSON.parse(File.read(ENV.fetch('IN')))
dry = ENV.fetch('DRY_RUN', '1') != '0'
fallback_name = ENV['FALLBACK_USER'].to_s.strip
force = ENV['FORCE'] == '1'
skip_paths = ENV['SKIP_PROJECTS'].to_s.split(',').map { |p| p.strip.delete_prefix('/').delete_suffix('/').downcase }.reject(&:empty?)
skip_project = lambda do |path|
  p = path.to_s.downcase
  skip_paths.any? { |s| p == s || p.start_with?("#{s}/") }
end

stats = Hash.new(0)
problems = []
users = {}

find_user = lambda do |name|
  next nil if name.blank?

  users.fetch(name) { users[name] = User.find_by_username(name) }
end

# FORCE=1이면 부가 항목을 savepoint 안에서 넣고, 실패하면 그 항목만 되돌리고 계속한다
attempt = lambda do |tag, what, &blk|
  next blk.call unless force

  ApplicationRecord.transaction(requires_new: true, &blk)
rescue StandardError => e
  raise unless force

  stats[:forced_skip] += 1
  problems << "#{tag}: #{what} 넣기 실패 → 빼고 넣음(FORCE=1): #{e.class}: #{e.message.lines.first&.strip}"
  nil
end

parse_time = ->(s) { s.present? ? Time.zone.parse(s) : nil }

data.each do |m|
  tag = "#{m['project']}!#{m['iid']}"
  if skip_project.(m['project'])
    stats[:skipped_by_setting] += 1
    next
  end
  project = Project.find_by_full_path(m['project'])
  unless project
    stats[:no_project] += 1
    problems << "#{tag}: 대상에 프로젝트 없음"
    next
  end

  if project.merge_requests.exists?(iid: m['iid'])
    stats[:exists] += 1
    next
  end

  repo = project.repository
  shas = %w[base_commit_sha start_commit_sha head_commit_sha].index_with { |k| m[k] }
  missing = shas.values.compact.uniq.reject { |sha| repo.commit(sha) }
  merge_sha = m['merge_commit_sha'] || m['squash_commit_sha']
  merge_missing = merge_sha && !repo.commit(merge_sha)
  # squash 병합 뒤 브랜치를 지우면 원래 커밋이 대상에 없다 → squash 커밋 하나로 변경 내용을 만든다(내용은 같고 커밋 목록만 1개)
  if missing.any? && (sq = m['squash_commit_sha'].presence && repo.commit(m['squash_commit_sha'])) && sq.parent_id
    shas = { 'base_commit_sha' => sq.parent_id, 'start_commit_sha' => sq.parent_id, 'head_commit_sha' => sq.id }
    missing = []
    problems << "#{tag}: 원래 커밋이 대상에 없어 squash 커밋 #{sq.id[0, 12]} 기준으로 변경 내용 생성(커밋 목록 1개)"
  end
  # 원본에서도 지워진 커밋(export의 missing_on_source)은 소스 싱크로 생기지 않는다 → 사유를 나눠 적는다
  gone = m['missing_on_source'].to_a
  why = ->(list) { (list - gone).empty? ? '원본에도 없음(지워진 커밋)' : '소스 싱크·archiveMrRefs 먼저 확인' }
  problems << "#{tag}: 대상 저장소에 없는 커밋 #{missing.map { |s| s[0, 12] }.join(', ')} → 변경 내용(diff) 없이 넣음, #{why.(missing)}" if missing.any?
  problems << "#{tag}: 병합 커밋 #{merge_sha[0, 12]}이 대상에 없음 → #{why.([merge_sha])}" if merge_missing

  if dry
    stats[:would_create] += 1
    next
  end

  ghost = fallback_name.present? ? find_user.(fallback_name) : Users::Internal.in_organization(project.organization).ghost
  who = lambda do |name|
    u = find_user.(name)
    [u || ghost, u ? nil : name]
  end
  with_origin = ->(text, lost) { lost ? "_(원본 작성자: #{lost})_\n\n#{text}" : text }

  label_for = lambda do |title|
    LabelsFinder.new(nil, project_id: project.id, include_ancestor_groups: true, title: title).execute(skip_authorization: true).first
  end

  ApplicationRecord.transaction do
    author, lost_author = who.(m['author'])
    created = parse_time.(m['created_at'])
    mr = project.merge_requests.new(
      iid: m['iid'],
      title: m['title'],
      description: with_origin.(m['description'], lost_author),
      source_project: project,
      target_project: project,
      source_branch: m['source_branch'],
      target_branch: m['target_branch'],
      author: author,
      squash: m['squash'],
      merge_commit_sha: m['merge_commit_sha'],
      squash_commit_sha: m['squash_commit_sha'],
      milestone: m['milestone'] && Milestone.for_projects_and_groups([project.id], project.group&.self_and_ancestors&.select(:id)).find_by(title: m['milestone']),
      created_at: created,
      updated_at: parse_time.(m['updated_at']) || created
    )
    mr.importing = true
    mr.state_id = MergeRequest.available_states[:merged]
    mr.merge_status = 'can_be_merged'
    begin
      mr.save!
    rescue ActiveRecord::RecordInvalid => e
      raise unless force

      mr.save!(validate: false)
      problems << "#{tag}: 검증 실패(#{e.message})를 무시하고 넣음(FORCE=1)"
    end

    attempt.(tag, '라벨·담당자·리뷰어') do
      labels = m['labels'].filter_map { |t| label_for.(t) }
      problems << "#{tag}: 대상에 없는 라벨 #{(m['labels'] - labels.map(&:title)).join(', ')}" if labels.size < m['labels'].size
      mr.labels = labels
      mr.assignees = m['assignees'].filter_map { |n| find_user.(n) }
      mr.reviewers = m['reviewers'].filter_map { |n| find_user.(n) }
    end

    # 변경 내용: 커밋이 대상에 있을 때만 만든다. 이후 GC로 사라지지 않게 MR head ref를 둔다
    diff = nil
    if missing.empty? && shas['head_commit_sha']
      diff = attempt.(tag, '변경 내용(diff)') do
        repo.write_ref(mr.ref_path, shas['head_commit_sha'])
        d = mr.merge_request_diffs.create!(**shas.symbolize_keys)
        mr.update_columns(latest_merge_request_diff_id: d.id)
        d
      end
    end
    stats[:no_diff] += 1 unless diff
    attempt.(tag, '병합 커밋 보존 ref') { repo.keep_around(merge_sha, source: 'MergeRequest') } if merge_sha && !merge_missing

    merged_at = parse_time.(m['merged_at']) || mr.updated_at
    merger, = who.(m['merged_by'])
    attempt.(tag, '병합 기록(시각·병합자)') do
      metrics = mr.metrics || mr.build_metrics(target_project_id: project.id)
      metrics.update!(merged_at: merged_at, merged_by: merger, target_project_id: project.id, created_at: created)
      ResourceStateEvent.create!(user: merger, merge_request: mr, state: :merged, created_at: merged_at)
    end

    attempt.(tag, '승인') do
      m['approved_by'].to_a.filter_map { |n| find_user.(n) }.each do |u|
        Approval.create!(merge_request: mr, user: u, created_at: merged_at, updated_at: merged_at)
      end
    end

    m['notes'].each do |n|
      attempt.(tag, "댓글(#{n['created_at']})") do
        note_author, lost = who.(n['author'])
        common = {
          project: project,
          noteable: mr,
          author: note_author,
          created_at: parse_time.(n['created_at']),
          updated_at: parse_time.(n['updated_at']) || parse_time.(n['created_at']),
          resolved_at: parse_time.(n['resolved_at']),
          resolved_by: find_user.(n['resolved_by'])
        }
        pos = n['position']
        # 줄 코멘트: 대상 변경 내용이 원본과 같은 커밋 기준일 때만 위치 그대로 넣는다
        if pos && diff && pos['head_sha'] == diff.head_commit_sha && pos['base_sha'] == diff.base_commit_sha
          position = Gitlab::Diff::Position.new(pos.symbolize_keys)
          dn = DiffNote.new(**common, note: with_origin.(n['body'], lost), discussion_id: n['discussion_id'],
            position: position, original_position: position, line_code: position.line_code(repo))
          dn.importing = true
          next true if dn.save

          problems << "#{tag}: 줄 코멘트 위치를 쓸 수 없어 일반 스레드로 넣음(#{dn.errors.full_messages.first})"
        end
        body = n['body'].to_s
        if pos
          line = pos['new_line'] || pos['old_line']
          body = "`#{pos['new_path'] || pos['old_path']}#{line ? ":#{line}" : ''}`\n\n#{body}"
        end
        threaded = %w[DiscussionNote DiffNote].include?(n['type'])
        note = Note.new(**common, note: with_origin.(body, lost),
          type: threaded ? 'DiscussionNote' : nil, discussion_id: threaded ? n['discussion_id'] : nil)
        note.importing = true
        note.save!
      end
    end
    # 화면의 댓글 수·마지막 갱신 시각이 원본과 같게 (콜백이 바꾼 값을 되돌림)
    mr.update_columns(updated_at: parse_time.(m['updated_at']) || created)
  end
  stats[:created] += 1
rescue StandardError => e
  stats[:failed] += 1
  problems << "#{tag}: 실패 #{e.class}: #{e.message.lines.first&.strip}"
end

puts(dry ? '점검(DRY_RUN=1): 실제로 넣지 않음' : '넣기 완료')
puts 'FORCE=1: 부가 항목 실패는 빼고 MR을 넣음' if force
puts "제외 프로젝트(SKIP_PROJECTS): #{skip_paths.join(', ')}" if skip_paths.any?
puts "전체 #{data.size}건: #{stats.map { |k, v| "#{k}=#{v}" }.join(', ')}"
problems.each { |p| puts "  - #{p}" }
