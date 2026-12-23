#!/bin/bash
set -e

python manage.py wait_for_db
# Wait for migrations
python manage.py wait_for_migrations
# Run the processes
celery -A plane worker -l info --concurrency="${CELERY_CONCURRENCY:-2}"  # bitcafe seam: not one per core