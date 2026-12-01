"""Train the sign model and write data/model.json for the web page.

    python train_model.py                       # recorded glove data in data/SensorData.csv
    python train_model.py my-signs.json ...     # plus recordings exported from the page

Needs: pip install scikit-learn
"""
import csv
import json
import sys

import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import classification_report
from sklearn.model_selection import LeaveOneOut, cross_val_predict
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

SENTENCES = [
    'At rest',
    'Hello nice to meet you',
    "What's your name?",
    'How are you?',
    'Where do you work?',
    'I am learning sign language',
]
# Spelling used in SensorData.csv -> sentence shown on the page
RENAME = {"Whats you're name?": "What's your name?"}
FEATURES = 132  # 11 sensor channels x 12 frames, same layout as the firmware


def load_csv(path):
    for row in csv.reader(open(path, encoding='utf-8')):
        if len(row) < FEATURES + 1:
            continue
        label = RENAME.get(row[FEATURES].strip(), row[FEATURES].strip())
        if label in SENTENCES:
            yield [float(v) for v in row[:FEATURES]], label


def load_export(path):
    for s in json.load(open(path, encoding='utf-8')):
        if s.get('label') in SENTENCES and len(s.get('x', [])) == FEATURES:
            yield s['x'], s['label']


def main():
    rows = list(load_csv('data/SensorData.csv'))
    for path in sys.argv[1:]:
        rows += list(load_export(path))
    X = np.array([r[0] for r in rows])
    y = np.array([r[1] for r in rows])
    print(f'{len(y)} recordings:', {s: int((y == s).sum()) for s in SENTENCES})

    model = make_pipeline(StandardScaler(), LogisticRegression(C=1.0, max_iter=5000))
    # Each recording is predicted by a model that never saw it
    print(classification_report(y, cross_val_predict(model, X, y, cv=LeaveOneOut()), zero_division=0))

    model.fit(X, y)
    scaler, clf = model
    out = {
        'labels': clf.classes_.tolist(),
        'mean': scaler.mean_.round(6).tolist(),
        'scale': scaler.scale_.round(6).tolist(),
        'coef': clf.coef_.round(6).tolist(),
        'intercept': clf.intercept_.round(6).tolist(),
    }
    json.dump(out, open('data/model.json', 'w'))
    print('wrote data/model.json')


if __name__ == '__main__':
    main()
