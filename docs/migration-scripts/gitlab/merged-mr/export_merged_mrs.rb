# frozen_string_literal: true

# AS-IS(원본) GitLab에서 병합된 MR을 JSON으로 뽑는다. 읽기만 하고 DB·저장소를 바꾸지 않음.
#
#   sudo SINCE=2026-11-01 OUT=/tmp/merged_mrs.json gitlab-rails runner /path/export_merged_mrs.rb
#
# SINCE  필수. 이 시각 이후에 "만들어진" 병합 MR만 뽑음(백업 시점). 그 전에 만들어진 MR은 백업·복원으로 대상에 있음
# GROUP  선택. 이 그룹(하위 포함) 경로의 프로젝트만. 비우면 전체
# OUT    결과 파일(기본 /tmp/merged_mrs.json). 권한 600

require 'json'

since = Time.zone.parse(ENV.fetch('SINCE'))
group = ENV['GROUP'].to_s.strip
out = ENV.fetch('OUT', '/tmp/merged_mrs.json')

scope = MergeRequest.merged.where('merge_requests.created_at >= ?', since)
         .where('merge_requests.source_project_id = merge_requests.target_project_id')
         .includes(:target_project, :author, :metrics, :labels, :assignees, :reviewers, :milestone, :merge_request_diff)
         .order(:target_project_id, :iid)

forks = MergeRequest.merged.where('created_at >= ?', since)
         .where('source_project_id <> target_project_id').count

uname = ->(u) { u&.username }
time = ->(t) { t&.utc&.iso8601(3) }

rows = []
gone_mrs = 0
scope.find_each do |mr|
  path = mr.target_project.full_path
  next if group.present? && !(path == group || path.start_with?("#{group}/"))

  diff = mr.merge_request_diff
  # SHA는 DB 기록이라 원본 저장소에 커밋이 남아 있는지는 따로 본다(읽기만 함).
  # 브랜치 force push·삭제 뒤 GC로 지워졌으면 원본에도 없어 소스 싱크로 옮길 수 없다
  repo = mr.target_project.repository
  shas = [mr.merge_commit_sha, mr.squash_commit_sha, diff&.base_commit_sha, diff&.start_commit_sha, diff&.head_commit_sha].compact.uniq
  missing_on_source = shas.reject { |sha| repo.commit(sha) }
  gone_mrs += 1 if missing_on_source.any?
  notes = mr.notes.where(system: false).order(:created_at, :id).map do |n|
    pos = n.respond_to?(:position) && n.position ? n.position : nil
    {
      author: uname.(n.author),
      body: n.note,
      created_at: time.(n.created_at),
      updated_at: time.(n.updated_at),
      type: n.type,
      discussion_id: n.discussion_id,
      resolved_at: time.(n.resolved_at),
      resolved_by: uname.(n.resolved_by),
      # 줄 단위 코멘트(DiffNote) 위치. 대상 변경 내용이 같은 커밋 기준이면 그대로 줄 코멘트로, 아니면 위치를 본문 앞에 적은 스레드로 넣음
      position: pos&.to_h
    }
  end

  rows << {
    project: path,
    iid: mr.iid,
    title: mr.title,
    description: mr.description,
    author: uname.(mr.author),
    created_at: time.(mr.created_at),
    updated_at: time.(mr.updated_at),
    source_branch: mr.source_branch,
    target_branch: mr.target_branch,
    squash: mr.squash,
    merge_commit_sha: mr.merge_commit_sha,
    squash_commit_sha: mr.squash_commit_sha,
    merged_at: time.(mr.metrics&.merged_at),
    merged_by: uname.(mr.metrics&.merged_by),
    base_commit_sha: diff&.base_commit_sha,
    start_commit_sha: diff&.start_commit_sha,
    head_commit_sha: diff&.head_commit_sha,
    missing_on_source: missing_on_source,
    labels: mr.labels.map(&:title),
    assignees: mr.assignees.map(&:username),
    reviewers: mr.reviewers.map(&:username),
    approved_by: mr.approvals.includes(:user).map { |a| a.user&.username }.compact,
    milestone: mr.milestone&.title,
    notes: notes
  }
end

File.write(out, JSON.pretty_generate(rows))
File.chmod(0o600, out)
puts "병합 MR #{rows.size}건 → #{out} (SINCE=#{since.iso8601}#{group.present? ? ", GROUP=#{group}" : ''})"
puts "원본 저장소에도 커밋이 없는 MR #{gone_mrs}건(missing_on_source): 대상에서는 변경 내용(diff) 없이 들어감" if gone_mrs.positive?
puts "제외: 포크에서 온 병합 MR #{forks}건(대상에 포크 프로젝트가 없어 옮기지 않음)" if forks.positive?
