function replaceOnce(contents, original, replacement, description) {
  if (contents.split(original).length !== 2) {
    throw new Error(`Pinned iOS navigation changed (${description}); refusing an approximate patch.`);
  }
  return contents.replace(original, () => replacement);
}

function patchIosMenuGeometry(contents) {
  const withTrailingSpacing = replaceOnce(contents, 'static let trailingSpacing: CGFloat = 10',
    'static let trailingSpacing: CGFloat = 7', 'capsule trailing spacing');
  // Keep the platform's existing portrait/landscape safe-area offsets.
  return replaceOnce(withTrailingSpacing, 'static let titleTrailingGap: CGFloat = 13',
    'static let titleTrailingGap: CGFloat = 2', 'title clearance');
}

function patchIosPageNavigation(contents) {
  let styledContents = replaceOnce(contents,
    'titleLabel.font = .systemFont(ofSize: 17, weight: .semibold)',
    'titleLabel.font = .systemFont(ofSize: 17, weight: .medium)\n        titleLabel.numberOfLines = 1', 'title typography');
  styledContents = replaceOnce(styledContents,
    'titleLabel.leadingAnchor.constraint(greaterThanOrEqualTo: backButton.trailingAnchor, constant: 8),',
    'titleLabel.leadingAnchor.constraint(\n                greaterThanOrEqualTo: contentView.leadingAnchor,\n                constant: DMPMenuButtonLayout.titleTrailingInset\n            ),', 'symmetric title clearance');
  // Reserve the leading slot for the complete title/loading group, not just the label.
  return replaceOnce(styledContents,
    'loadingIndicator.centerYAnchor.constraint(equalTo: titleLabel.centerYAnchor),',
    'loadingIndicator.leadingAnchor.constraint(\n                greaterThanOrEqualTo: contentView.leadingAnchor,\n                constant: DMPMenuButtonLayout.titleTrailingInset\n            ),\n            loadingIndicator.centerYAnchor.constraint(equalTo: titleLabel.centerYAnchor),', 'loading indicator clearance');
}

function patchIosCapsule(contents) {
  let styledContents = replaceOnce(contents,
    'capsuleView?.layer.shadowOpacity = fill.cgColor.alpha == 1 ? 0.08 : 0',
    'capsuleView?.layer.shadowOpacity = 0', 'updated capsule shadow');
  styledContents = replaceOnce(styledContents,
    '        let rule = whiteForeground ? UIColor.white.withAlphaComponent(0.3)\n            : UIColor(red: 229 / 255, green: 229 / 255, blue: 229 / 255, alpha: 1)\n        capsuleView?.layer.borderColor = rule.cgColor\n        capsuleSeparatorView?.backgroundColor = rule',
    '        capsuleView?.layer.borderColor = icon.withAlphaComponent(0.16).cgColor\n        capsuleSeparatorView?.backgroundColor = icon.withAlphaComponent(0.20)', 'adaptive capsule outline');
  styledContents = replaceOnce(styledContents,
    '        capsuleView.layer.borderColor = UIColor(\n            red: 229 / 255, green: 229 / 255, blue: 229 / 255, alpha: 1\n        ).cgColor',
    '        capsuleView.layer.borderColor = iconColor.withAlphaComponent(0.16).cgColor', 'initial capsule outline');
  styledContents = replaceOnce(styledContents,
    'capsuleView.layer.shadowOpacity = fillColor.cgColor.alpha == 1 ? 0.08 : 0',
    'capsuleView.layer.shadowOpacity = 0', 'initial capsule shadow');
  styledContents = replaceOnce(styledContents,
    '        separatorView.backgroundColor = UIColor(\n            red: 233 / 255, green: 233 / 255, blue: 233 / 255, alpha: 1\n        )',
    '        separatorView.backgroundColor = iconColor.withAlphaComponent(0.20)', 'initial capsule separator');
  styledContents = replaceOnce(styledContents,
    'let centers: [(CGFloat, CGFloat)] = [(5, 2), (11, 3.2), (17, 2)]',
    'let centers: [(CGFloat, CGFloat)] = [(3.8, 1.7), (11, 2.5), (18.2, 1.7)]', 'menu icon weight');
  styledContents = replaceOnce(styledContents, 'cgContext.setLineWidth(2.4)', 'cgContext.setLineWidth(1.7)', 'close outline weight');
  styledContents = replaceOnce(styledContents,
    'cgContext.strokeEllipse(in: CGRect(x: 3.2, y: 3.2, width: 15.6, height: 15.6))',
    'cgContext.strokeEllipse(in: CGRect(x: 4, y: 4, width: 14, height: 14))', 'close outline geometry');
  styledContents = replaceOnce(styledContents,
    'x: center.x - 3.1,\n                y: center.y - 3.1,\n                width: 6.2,\n                height: 6.2',
    'x: center.x - 2.5,\n                y: center.y - 2.5,\n                width: 5,\n                height: 5', 'close center weight');
  return styledContents;
}

module.exports = { patchIosMenuGeometry, patchIosPageNavigation, patchIosCapsule };
